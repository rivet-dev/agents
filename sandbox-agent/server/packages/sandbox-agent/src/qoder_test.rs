use super::*;
use futures::StreamExt;
use serde_json::json;
use std::os::unix::fs::PermissionsExt;

// Exercise the same stdio process and notification stream as the HTTP router,
// without requiring a Qoder account or submitting a paid prompt.
#[tokio::test]
async fn qoder_session_permissions_follow_up_and_cancellation() {
    let dir = tempfile::tempdir().unwrap();
    let manager = AgentManager::new(dir.path()).unwrap();
    let launcher = manager.agent_process_path(AgentId::Qoder);
    std::fs::create_dir_all(launcher.parent().unwrap()).unwrap();
    std::fs::write(&launcher, r#"#!/usr/bin/env python3
import json, sys
def send(**payload):
    print(json.dumps(dict(jsonrpc="2.0", **payload)), flush=True)
def read():
    return json.loads(sys.stdin.readline())
init = read()
assert init["method"] == "initialize"
send(id=init["id"], result={"protocolVersion":1})
new = read()
assert new["method"] == "session/new"
send(id=new["id"], result={"sessionId":"s"})
for turn in range(3):
    prompt = read()
    assert prompt["method"] == "session/prompt" and prompt["params"]["sessionId"] == "s"
    send(method="session/update", params={"sessionId":"s","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":str(turn)}}})
    if turn == 2:
        assert read()["method"] == "session/cancel"
        send(id=prompt["id"], result={"stopReason":"cancelled"})
        break
    send(method="session/update", params={"sessionId":"s","update":{"sessionUpdate":"tool_call","toolCallId":"t","title":"Read file","kind":"read","status":"pending"}})
    send(id=100+turn,method="session/request_permission",params={"sessionId":"s","toolCall":{"toolCallId":"t"},"options":[{"optionId":"allow","kind":"allow_once","name":"Allow"},{"optionId":"deny","kind":"reject_once","name":"Deny"}]})
    response = read()
    assert response["id"] == 100+turn
    assert response["result"]["outcome"]["optionId"] == ["allow","deny"][turn]
    send(method="session/update", params={"sessionId":"s","update":{"sessionUpdate":"tool_call_update","toolCallId":"t","status":["completed","failed"][turn]}})
    send(id=prompt["id"], result={"stopReason":"end_turn"})
"#).unwrap();
    std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o755)).unwrap();
    let proxy = AcpProxyRuntime::new(Arc::new(manager));
    tokio::time::timeout(
        Duration::from_secs(10),
        exercise_session(&proxy, dir.path()),
    )
    .await
    .expect("Qoder session timed out");
}

async fn exercise_session(proxy: &AcpProxyRuntime, cwd: &std::path::Path) {
    let init = json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}});
    proxy.post("q", Some(AgentId::Qoder), init).await.unwrap();
    let new =
        json!({"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":cwd,"mcpServers":[]}});
    let ProxyPostOutcome::Response(session) = proxy.post("q", None, new).await.unwrap() else {
        panic!("missing session")
    };
    assert_eq!(session["result"]["sessionId"], "s");
    let mut events = proxy
        .notification_stream("q", None)
        .await
        .unwrap()
        .filter(|event| futures::future::ready(event.get("method").is_some()));
    for turn in 0..3 {
        let prompt = json!({"jsonrpc":"2.0","id":3+turn,"method":"session/prompt","params":{"sessionId":"s","prompt":[{"type":"text","text":"continue"}]}});
        let interact = async {
            let update = events.next().await.unwrap();
            assert_eq!(update["method"], "session/update");
            assert_eq!(
                update["params"]["update"]["content"]["text"],
                turn.to_string()
            );
            let message = if turn == 2 {
                json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"s"}})
            } else {
                let tool = events.next().await.unwrap();
                assert_eq!(tool["params"]["update"]["sessionUpdate"], "tool_call");
                let request = events.next().await.unwrap();
                assert_eq!(
                    request["params"]["toolCall"]["toolCallId"],
                    tool["params"]["update"]["toolCallId"]
                );
                assert_eq!(request["method"], "session/request_permission");
                let option = if turn == 0 { "allow" } else { "deny" };
                json!({"jsonrpc":"2.0","id":request["id"],"result":{"outcome":{"outcome":"selected","optionId":option}}})
            };
            assert!(matches!(
                proxy.post("q", None, message).await.unwrap(),
                ProxyPostOutcome::Accepted
            ));
            if turn != 2 {
                let update = events.next().await.unwrap();
                assert_eq!(
                    update["params"]["update"]["sessionUpdate"],
                    "tool_call_update"
                );
                assert_eq!(
                    update["params"]["update"]["status"],
                    if turn == 0 { "completed" } else { "failed" }
                );
            }
        };
        let (result, ()) = tokio::join!(proxy.post("q", None, prompt), interact);
        let ProxyPostOutcome::Response(response) = result.unwrap() else {
            panic!("missing prompt response")
        };
        assert_eq!(
            response["result"]["stopReason"],
            if turn == 2 { "cancelled" } else { "end_turn" }
        );
    }
    proxy.delete("q").await.unwrap();
    assert!(proxy.list_instances().await.is_empty());
}

#[test]
fn qoder_login_hint_preserves_the_original_error() {
    let dir = tempfile::tempdir().unwrap();
    let manager = AgentManager::new(dir.path()).unwrap();
    let error = json!({"error":{"code":-32000,"message":"Authentication required"}});
    let result = annotate_agent_error(&manager, AgentId::Qoder, error.clone());
    assert_eq!(result["error"]["code"], -32000);
    assert!(result["error"]["message"]
        .as_str()
        .unwrap()
        .contains("`qodercli login`"));
    assert!(result["error"]["message"]
        .as_str()
        .unwrap()
        .contains("QODER_PERSONAL_ACCESS_TOKEN"));
    assert_eq!(
        annotate_agent_error(&manager, AgentId::Codex, error.clone()),
        error
    );
    let launcher = manager.agent_process_path(AgentId::Qoder);
    let cli = manager
        .agent_process_storage_dir(AgentId::Qoder)
        .join("node_modules/.bin/qodercli");
    std::fs::create_dir_all(cli.parent().unwrap()).unwrap();
    std::fs::write(launcher, "").unwrap();
    std::fs::write(&cli, "").unwrap();
    let managed = annotate_agent_error(&manager, AgentId::Qoder, error.clone());
    assert!(managed["error"]["message"]
        .as_str()
        .unwrap()
        .contains(&format!("'{}' login", cli.display())));

    let other = json!({"error":{"message":"invalid model"}});
    assert_eq!(
        annotate_agent_error(&manager, AgentId::Qoder, other.clone()),
        other
    );
}
