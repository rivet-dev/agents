#![cfg(unix)]

use std::{env, fs, os::unix::fs::PermissionsExt, time::Duration};

use axum::{body::Body, http::Request, Router};
use http_body_util::BodyExt;
use sandbox_agent::router::{build_router, AppState, AuthConfig};
use sandbox_agent_agent_management::agents::{AgentId, AgentManager};
use serde_json::{json, Value};
use tower::ServiceExt;

async fn request(app: &Router, path: &str, body: Option<Value>) -> Value {
    let request = Request::builder()
        .method(if body.is_some() { "POST" } else { "GET" })
        .uri(path)
        .header("content-type", "application/json")
        .body(body.map_or_else(Body::empty, |v| Body::from(v.to_string())))
        .unwrap();
    let response = tokio::time::timeout(Duration::from_secs(10), app.clone().oneshot(request))
        .await
        .unwrap()
        .unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    assert!(status.is_success(), "{path}: {status} {bytes:?}");
    serde_json::from_slice(&bytes).unwrap()
}

// Keep the environment and OpenCode database isolated in this test executable.
#[tokio::test]
async fn qoder_discovery_and_opencode_dispatch() {
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("config");
    env::set_var("QODER_CONFIG_DIR", &config);
    env::set_var("QODER_PERSONAL_ACCESS_TOKEN", "  ");
    env::set_var("OPENCODE_COMPAT_DB_PATH", dir.path().join("opencode.db"));
    let manager = AgentManager::new(dir.path()).unwrap();
    let launcher = manager.agent_process_path(AgentId::Qoder);
    fs::create_dir_all(launcher.parent().unwrap()).unwrap();
    fs::write(&launcher, r#"#!/usr/bin/env python3
import json, sys
for method, result in [("initialize", {"protocolVersion": 1}), ("session/new", {"sessionId": "qoder-test"}), ("session/prompt", {"stopReason": "end_turn"})]:
    msg = json.loads(sys.stdin.readline())
    assert msg["method"] == method
    if method == "session/prompt":
        assert msg["params"]["sessionId"] == "qoder-test"
    print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}), flush=True)
"#).unwrap();
    fs::set_permissions(&launcher, fs::Permissions::from_mode(0o755)).unwrap();
    let cli = manager
        .agent_process_storage_dir(AgentId::Qoder)
        .join("node_modules/.bin/qodercli");
    fs::create_dir_all(cli.parent().unwrap()).unwrap();
    fs::write(&cli, "#!/bin/sh\n[ \"$*\" = --version ] && echo 1.2.1\n").unwrap();
    fs::set_permissions(&cli, fs::Permissions::from_mode(0o755)).unwrap();
    let app = build_router(AppState::new(AuthConfig::disabled(), manager));

    // Clients that run native commands need the CLI path, not the ACP launcher.
    let info = request(&app, "/v1/agents/qoder?config=true", None).await;
    assert_eq!(info["path"], cli.to_str().unwrap());
    assert_eq!(info["version"], "1.2.1");
    assert_eq!(info["capabilities"]["mcpTools"], true);
    let cursor = request(&app, "/v1/agents/cursor", None).await;
    assert_eq!(cursor["capabilities"]["mcpTools"], false);

    fs::create_dir_all(config.join(".auth")).unwrap();
    fs::write(config.join(".auth/machine_id"), "device").unwrap();
    let agents = request(&app, "/v1/agents", None).await;
    let qoder = agents["agents"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["id"] == "qoder")
        .unwrap();
    assert_eq!(qoder["installed"], true);
    assert_eq!(qoder["capabilities"]["mcpTools"], true);
    assert_eq!(qoder["credentialsAvailable"], false);
    let providers = request(&app, "/opencode/provider", None).await;
    assert_eq!(providers["default"]["qoder"], "default");
    assert!(providers["all"]
        .as_array()
        .unwrap()
        .iter()
        .any(|p| p["id"] == "qoder" && p["models"]["default"]["id"] == "default"));
    assert!(!providers["connected"]
        .as_array()
        .unwrap()
        .contains(&json!("qoder")));

    let user = config.join(".auth/user");
    fs::write(&user, "").unwrap();
    assert_eq!(
        request(&app, "/v1/agents/qoder", None).await["credentialsAvailable"],
        false
    );
    fs::write(&user, "saved login").unwrap();
    assert_eq!(
        request(&app, "/v1/agents/qoder", None).await["credentialsAvailable"],
        true
    );

    for selection in [
        json!({"model":{"providerID":"qoder","modelID":"default"}}),
        json!({"providerID":"qoder"}),
        json!({"agent":"qoder"}),
    ] {
        let session = request(&app, "/opencode/session", Some(json!({}))).await;
        let path = format!(
            "/opencode/session/{}/message",
            session["id"].as_str().unwrap()
        );
        let mut prompt = selection;
        prompt["parts"] = json!([{"type":"text","text":"hello"}]);
        let reply = request(&app, &path, Some(prompt)).await;
        assert_eq!(reply["info"]["agent"], "qoder");
        assert_eq!(reply["info"]["providerID"], "qoder");
        assert_eq!(reply["info"]["modelID"], "default");
    }
}
