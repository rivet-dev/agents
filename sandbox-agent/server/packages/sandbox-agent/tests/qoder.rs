#![cfg(unix)]

use std::{env, fs, os::unix::fs::PermissionsExt, time::Duration};

use axum::{
    body::Body,
    http::{Request, StatusCode},
    Router,
};
use http_body_util::BodyExt;
use sandbox_agent::router::{build_router, AppState, AuthConfig};
use sandbox_agent_agent_management::agents::{AgentId, AgentManager};
use serde_json::{json, Value};
use tower::ServiceExt;

async fn call(app: &Router, path: &str, body: Option<Value>) -> (StatusCode, Value) {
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
    (status, serde_json::from_slice(&bytes).unwrap())
}

async fn request(app: &Router, path: &str, body: Option<Value>) -> Value {
    let (status, value) = call(app, path, body).await;
    assert!(status.is_success(), "{path}: {status} {value}");
    value
}

async fn answer_permissions(app: &Router, session_id: &str) {
    for decision in ["once", "always", "deny", "always", "always"] {
        let id = loop {
            let list = request(app, "/opencode/permission", None).await;
            if let Some(item) = list
                .as_array()
                .unwrap()
                .iter()
                .find(|item| item["sessionID"] == session_id)
            {
                let metadata = &item["metadata"];
                if decision == "deny" {
                    assert_eq!(item["permission"], "read");
                    assert_eq!(item["patterns"], json!(["*.md"]));
                    assert_eq!(metadata, &json!({"source":"legacy"}));
                } else {
                    assert_eq!(metadata["toolCall"]["toolCallId"], "t");
                    assert_eq!(metadata["toolCall"]["title"], "Read");
                    assert_eq!(metadata["toolCall"]["rawInput"]["path"], "README.md");
                    assert_eq!(
                        metadata["options"][1],
                        json!({
                            "optionId":"proceed_once", "kind":"allow_once", "name":"Allow"
                        })
                    );
                    if decision == "once" {
                        assert_eq!(metadata["source"], "qoder");
                    }
                }
                break item["id"].as_str().unwrap().to_owned();
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        let global = format!("/opencode/permission/{id}/reply");
        let legacy = format!("/opencode/session/{session_id}/permissions/{id}");
        if decision == "once" {
            for (path, body) in [(&global, json!({})), (&legacy, json!({"response":"typo"}))] {
                assert_eq!(call(app, path, Some(body)).await.0, StatusCode::BAD_REQUEST);
            }
        }
        let response = if decision == "deny" {
            request(app, &legacy, Some(json!({"response":decision}))).await
        } else {
            request(app, &global, Some(json!({"reply":decision}))).await
        };
        assert_eq!(response, true);
    }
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
        if msg["params"]["prompt"][0]["text"] == "permissions":
            options = [
                {"optionId":"cancel","kind":"reject_once","name":"Deny"},
                {"optionId":"proceed_once","kind":"allow_once","name":"Allow"},
                {"optionId":"proceed_always","kind":"allow_always","name":"Always"},
            ]
            for index, expected in enumerate(["proceed_once", "proceed_always", "cancel", None, None]):
                choices = options[:2] if index == 3 else options
                if index == 4:
                    choices = options + [{"optionId":"yolo","kind":"allow_always","name":"Bypass"}]
                params = {"sessionId":"qoder-test","options":choices}
                if index == 2:
                    params.update(permission="read", patterns=["*.md"], metadata={"source":"legacy"})
                else:
                    params["toolCall"] = {"toolCallId":"t","title":"Read","rawInput":{"path":"README.md"}}
                    if index == 0:
                        params["metadata"] = {"source":"qoder"}
                print(json.dumps({"jsonrpc":"2.0","id":100+index,"method":"session/request_permission","params":params}), flush=True)
                reply = json.loads(sys.stdin.readline())
                assert reply["id"] == 100+index
                outcome = {"outcome":"selected","optionId":expected} if expected else {"outcome":"cancelled"}
                assert reply["result"] == {"outcome":outcome}, reply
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
        let permissions = prompt.get("model").is_some();
        let text = if permissions { "permissions" } else { "hello" };
        prompt["parts"] = json!([{"type":"text","text":text}]);
        let turn = request(&app, &path, Some(prompt));
        let reply = if permissions {
            let (reply, ()) = tokio::join!(turn, async {
                tokio::time::timeout(
                    Duration::from_secs(8),
                    answer_permissions(&app, session["id"].as_str().unwrap()),
                )
                .await
                .unwrap()
            });
            reply
        } else {
            turn.await
        };
        assert_eq!(reply["info"]["agent"], "qoder");
        assert_eq!(reply["info"]["providerID"], "qoder");
        assert_eq!(reply["info"]["modelID"], "default");
    }
}
