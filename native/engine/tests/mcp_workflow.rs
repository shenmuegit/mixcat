mod support;
use mixcat_engine::state::SESSION_TOOLS;
use serde_json::json;
use std::{
    collections::BTreeSet,
    fs,
    time::{Duration, Instant},
};
use support::{fixture, Engine};

const MCP_SESSION_DRIVER: &str = r#"
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';

export async function run(endpoint, threadId, turnId, input, notify) {
  const rpc = async (method, params) => {
    const response = await fetch(endpoint.url, {
      method: 'POST',
      headers: {
        ...endpoint.http_headers,
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ id: 1, jsonrpc: '2.0', method, params }),
      signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert(!payload.error, JSON.stringify(payload.error));
    return payload.result;
  };
  const call = (name, args, id) =>
    rpc('tools/call', {
      name,
      arguments: args,
      _meta: { threadId, callId: id, 'x-codex-turn-metadata': { turn_id: turnId } },
    });

  const listed = (await rpc('tools/list', {})).tools.map(t => t.name);
  writeFileSync('mcp-tools.json', JSON.stringify(listed));

  if (turnId === 'turn-1') {
    const context = (await call('get_project_context', {}, 'ctx-1')).structuredContent;
    assert(context.session && context.session.kind === 'issue', JSON.stringify(context));
    assert(context.primary_issue && context.primary_issue.identifier === 'I-1', JSON.stringify(context));
    assert.equal(context.nodes, undefined);
    assert.equal(context.edges, undefined);

    // Update issue owner to 'agent' via update_project_item and check actor identity.
    const updated = (
      await call(
        'update_project_item',
        {
          request_id: 'claim-issue',
          operation: 'edit',
          id: context.primary_issue.id,
          expected_revision: context.primary_issue.revision,
          ownerId: 'agent',
          status: 'doing',
        },
        'call-claim'
      )
    ).structuredContent;
    assert(updated.receipt.accepted);
    assert.equal(updated.detail.item.ownerId, 'agent');
    assert.equal(updated.detail.events.at(-1).actor.kind, 'session');
    assert.equal(updated.detail.events.at(-1).actor.sessionId, context.session.id);

    // Submit version 1 and version 2 with same review_key -> v1 becomes superseded!
    const v1 = (
      await call(
        'request_review',
        {
          request_id: 'rev-1',
          kind: 'review',
          review_key: 'architecture-plan',
          title: '架构核对',
          content: { summary: '初版方案' },
        },
        'call-rev-1'
      )
    ).structuredContent;
    assert.equal(v1.accepted, true);
    assert.equal(v1.version, 1);

    const v2 = (
      await call(
        'request_review',
        {
          request_id: 'rev-2',
          kind: 'review',
          review_key: 'architecture-plan',
          title: '架构核对',
          content: { summary: '修订版方案' },
        },
        'call-rev-2'
      )
    ).structuredContent;
    assert.equal(v2.accepted, true);
    assert.equal(v2.version, 2);

    const oldReview = (await call('get_review', { request_id: 'rev-1' }, 'call-get-1')).structuredContent;
    assert.equal(oldReview.status, 'superseded');
    assert.equal(oldReview.supersededBy, v2.review_id);

    const history = (
      await call('read_history', { session_id: context.session.id, limit: 10 }, 'call-hist')
    ).structuredContent;
    assert(Array.isArray(history.entries) && history.entries.length >= 1);

    writeFileSync('mcp-review-v2.json', JSON.stringify(v2));
  }

  notify('turn/completed', {
    threadId,
    turn: {
      id: turnId,
      status: 'completed',
      items: [{ id: `msg-${turnId}`, type: 'agentMessage', text: `MCP 回合 ${turnId} 完成` }],
    },
  });
}
"#;

#[test]
fn mcp_tools_list_exposes_only_session_tools_without_edge_or_handoff() {
    let root = fixture("fresh");
    let project = root.join("项目 空间");
    let host = root.join("host-codex");
    fs::create_dir(&host).unwrap();
    fs::write(
        host.join("auth.json"),
        json!({"tokens":{"access_token":"fixture-access","account_id":"fixture-account"}})
            .to_string(),
    )
    .unwrap();
    fs::write(
        project.join("app-server"),
        include_str!("workflow-server.cjs"),
    )
    .unwrap();
    fs::write(project.join("mcp-session.mjs"), MCP_SESSION_DRIVER).unwrap();

    let engine = Engine::start(&root);
    let issue = engine.request(json!({
        "id": "mk-issue",
        "envelope": {
            "id": "mk-issue",
            "command": {
                "type": "update_project_item",
                "projectId": "project-fixture",
                "input": {
                    "request_id": "issue-mcp-1",
                    "operation": "create",
                    "kind": "issue",
                    "title": "验证精简 MCP 目录",
                    "body": "无任何 edge_ 或 handoff 工具",
                    "acceptance": "仅暴露 SESSION_TOOLS"
                }
            }
        }
    }));
    assert!(issue["error"].is_null(), "{issue}");
    let issue_id = issue["result"]["itemReceipt"]["itemId"]
        .as_str()
        .unwrap()
        .to_owned();

    let accepted = engine.request(json!({
        "id": "send",
        "envelope": {
            "id": "submit-mcp",
            "command": {
                "type": "send_message",
                "projectId": "project-fixture",
                "issueId": issue_id,
                "mode": "codex",
                "input": [{"type": "text", "text": "执行 MCP 核查"}]
            }
        }
    }));
    assert!(accepted["error"].is_null(), "{accepted}");

    let deadline = Instant::now() + Duration::from_secs(30);
    let mut snapshot = accepted["result"]["snapshot"].clone();
    while snapshot["selected"]["tasks"][0]["status"] != "completed" {
        if let Ok(reason) = fs::read_to_string(project.join("edge-failure")) {
            panic!("MCP session driver failed: {reason}");
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for MCP turn; tasks: {}",
            snapshot["selected"]["tasks"]
        );
        let update = engine.request(json!({
            "id": "next",
            "subscribe": true,
            "projectId": "project-fixture",
            "generation": snapshot["generation"],
            "revision": snapshot["revision"]
        }));
        if update["result"].is_object() {
            snapshot = update["result"]["snapshot"].clone();
        }
    }

    let listed: Vec<String> =
        serde_json::from_slice(&fs::read(project.join("mcp-tools.json")).unwrap()).unwrap();
    let actual_set: BTreeSet<&str> = listed.iter().map(String::as_str).collect();
    let expected_set: BTreeSet<&str> = SESSION_TOOLS.iter().copied().collect();
    assert_eq!(actual_set, expected_set);
    for forbidden in [
        "handoff",
        "send_message",
        "get_delivery",
        "complete_task",
        "update_workflow",
    ] {
        assert!(!actual_set.contains(forbidden), "leaked {forbidden}");
    }
    assert!(
        !actual_set.iter().any(|name| name.starts_with("edge_")),
        "leaked edge_* tool: {actual_set:?}"
    );

    let reviews = snapshot["selected"]["humanReviews"].as_array().unwrap();
    assert_eq!(reviews.len(), 2);
    assert_eq!(reviews[0]["status"], "superseded");
    assert_eq!(reviews[0]["reviewKey"], "architecture-plan");
    assert_eq!(reviews[1]["status"], "pending");
    assert_eq!(reviews[1]["version"], 2);
    let pending_review = reviews[1].clone();
    let issue_session_id = pending_review["sessionId"].as_str().unwrap();
    let find_session = |snap: &serde_json::Value, sid: &str| {
        snap["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == sid)
            .cloned()
            .unwrap()
    };
    assert_eq!(find_session(&snapshot["selected"], "default-session")["status"], "idle");
    assert_eq!(find_session(&snapshot["selected"], issue_session_id)["status"], "blocked");
    assert_eq!(snapshot["selected"]["project"]["status"], "blocked");

    // Withdrawing the pending review clears the blocked status on both the issue session and project.
    let withdrawn = engine.request(json!({
        "id": "withdraw-v2",
        "envelope": {
            "id": "withdraw-v2",
            "command": {
                "type": "withdraw_review",
                "projectId": "project-fixture",
                "reviewId": pending_review["id"],
                "version": pending_review["version"],
                "bundleHash": pending_review["bundleHash"]
            }
        }
    }));
    assert!(withdrawn["error"].is_null(), "{withdrawn}");
    let after_withdraw = &withdrawn["result"]["snapshot"]["selected"];
    assert_eq!(after_withdraw["humanReviews"][1]["status"], "withdrawn");
    assert_eq!(find_session(after_withdraw, issue_session_id)["status"], "completed");
    assert_eq!(after_withdraw["project"]["status"], "completed");
}
