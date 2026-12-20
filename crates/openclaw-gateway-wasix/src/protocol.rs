use crate::{Gateway, login, model::Turn};
use anyhow::{Result, bail, ensure};
use axum::extract::ws::{Message, WebSocket};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use subtle::ConstantTimeEq;
use tokio::time::{Interval, interval, timeout};
use uuid::Uuid;

#[allow(dead_code)]
mod version {
    include!(concat!(env!("OUT_DIR"), "/protocol_versions.rs"));
}

use version::PROTOCOL_VERSION;

pub const MAX_PAYLOAD: usize = 65536;
const TICK_MS: u64 = 15000;
const SESSION: &str = "agent:main:main";
const SCOPES: [&str; 2] = ["operator.read", "operator.write"];

#[derive(Deserialize)]
struct Request {
    r#type: String,
    id: String,
    method: String,
    #[serde(default)]
    params: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Chat {
    session_key: String,
    message: String,
    idempotency_key: String,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

async fn send(ws: &mut WebSocket, frame: Value) -> Result<()> {
    timeout(
        Duration::from_secs(10),
        ws.send(Message::Text(frame.to_string().into())),
    )
    .await??;
    Ok(())
}

async fn reject(ws: &mut WebSocket, id: &str, message: &str) -> Result<()> {
    send(ws,json!({"type":"res","id":id,"ok":false,"error":{"code":"INVALID_REQUEST","message":message}})).await
}

async fn respond(ws: &mut WebSocket, id: &str, payload: Value) -> Result<()> {
    send(
        ws,
        json!({"type":"res","id":id,"ok":true,"payload":payload}),
    )
    .await
}

async fn receive(ws: &mut WebSocket) -> Result<Request> {
    while let Some(frame) = ws.recv().await {
        match frame? {
            Message::Text(text) => {
                let req: Request = serde_json::from_str(&text)?;
                ensure!(req.r#type == "req" && !req.id.is_empty() && req.id.len() <= 256);
                return Ok(req);
            }
            Message::Ping(_) | Message::Pong(_) => continue,
            _ => break,
        }
    }
    bail!("Socket closed")
}

fn authorized(params: &Value, token: &str) -> bool {
    let Some(credential) = params["auth"]["token"].as_str() else {
        return false;
    };
    let Some(scopes) = params["scopes"].as_array() else {
        return false;
    };
    bool::from(token.as_bytes().ct_eq(credential.as_bytes()))
        && params["role"] == "operator"
        && params["client"]["id"]
            .as_str()
            .is_some_and(|id| !id.is_empty())
        && params["minProtocol"]
            .as_u64()
            .is_some_and(|v| v > 0 && v <= u64::from(PROTOCOL_VERSION))
        && params["maxProtocol"]
            .as_u64()
            .is_some_and(|v| v >= u64::from(PROTOCOL_VERSION))
        && SCOPES.iter().all(|s| scopes.iter().any(|v| v == s))
}

async fn connect(ws: &mut WebSocket, gateway: &Gateway) -> Result<()> {
    send(
        ws,
        json!({"type":"event","event":"connect.challenge","payload":{
            "nonce":Uuid::new_v4().to_string(),"ts":now()
        }}),
    )
    .await?;
    let req = timeout(Duration::from_secs(10), receive(ws)).await??;
    if req.method != "connect" || !authorized(&req.params, &gateway.token) {
        reject(
            ws,
            &req.id,
            "Check the gateway token, protocol and operator scopes",
        )
        .await?;
        bail!("Connect denied")
    }
    let mut methods = vec!["chat.send"];
    let mut events = vec!["chat", "tick"];
    if gateway.provider.needs_login() {
        methods.push("account.login.start");
        events.push("account.login.completed");
    }
    respond(
        ws,
        &req.id,
        json!({
            "type":"hello-ok","protocol":PROTOCOL_VERSION,
            "server":{"version":env!("CARGO_PKG_VERSION"),"connId":Uuid::new_v4().to_string()},
            "features":{"methods":methods,"events":events},
            "snapshot":{"presence":[],"health":{"ok":true},"stateVersion":{"presence":0,"health":0},
                        "uptimeMs":gateway.started.elapsed().as_millis() as u64},
            "auth":{"method":"token","role":"operator","scopes":SCOPES},
            "policy":{"maxPayload":MAX_PAYLOAD,"maxBufferedBytes":262144,"tickIntervalMs":TICK_MS}
        }),
    )
    .await
}

async fn tick(ws: &mut WebSocket) -> Result<()> {
    send(
        ws,
        json!({"type":"event","event":"tick","payload":{"ts":now()}}),
    )
    .await
}

async fn during<T>(
    ws: &mut WebSocket,
    ticks: &mut Interval,
    task: impl Future<Output = T>,
) -> Result<T> {
    tokio::pin!(task);
    loop {
        tokio::select! {
            output = &mut task => return Ok(output),
            _ = ticks.tick() => tick(ws).await?,
            incoming = receive(ws) => reject(ws, &incoming?.id,"Wait for the active operation").await?,
        }
    }
}

async fn sign_in(
    ws: &mut WebSocket,
    ticks: &mut Interval,
    gateway: &Gateway,
    id: &str,
) -> Result<Option<login::Login>> {
    let http = &gateway.provider.http;
    let Ok(challenge) = during(ws, ticks, login::start(http)).await? else {
        reject(ws, id, "Could not start ChatGPT sign-in").await?;
        return Ok(None);
    };
    let login_id = Uuid::new_v4().to_string();
    respond(
        ws,
        id,
        json!({"loginId":login_id,"userCode":challenge.user_code,
        "verificationUrl":"https://auth.openai.com/codex/device"}),
    )
    .await?;
    let login = during(ws, ticks, login::complete(http, challenge))
        .await?
        .ok();
    send(
        ws,
        json!({"type":"event","event":"account.login.completed",
        "payload":{"loginId":login_id,"success":login.is_some()}}),
    )
    .await?;
    Ok(login)
}

async fn final_reply(ws: &mut WebSocket, turn: &Turn) -> Result<()> {
    send(
        ws,
        json!({"type":"event","event":"chat","payload":{
            "sessionKey":SESSION,"runId":turn.id,"seq":1,"state":"final",
            "message":{"role":"assistant","content":[{"type":"text","text":turn.assistant}]}
        }}),
    )
    .await
}

pub async fn serve(mut ws: WebSocket, gateway: &Gateway) -> Result<()> {
    connect(&mut ws, gateway).await?;
    let mut ticks = interval(Duration::from_millis(TICK_MS));
    ticks.tick().await;
    let mut history = Vec::<Turn>::new();
    let mut login = None;
    loop {
        let req = tokio::select! {
            incoming = receive(&mut ws) => incoming?,
            _ = ticks.tick() => { tick(&mut ws).await?; continue }
        };
        if req.method == "account.login.start" && gateway.provider.needs_login() && login.is_none()
        {
            login = sign_in(&mut ws, &mut ticks, gateway, &req.id).await?;
            continue;
        }
        if req.method != "chat.send" {
            reject(&mut ws, &req.id, "Method unavailable").await?;
            continue;
        }
        if gateway.provider.needs_login() && login.is_none() {
            reject(&mut ws, &req.id, "Sign in with ChatGPT first").await?;
            continue;
        }
        let Ok(chat) = serde_json::from_value::<Chat>(req.params) else {
            reject(
                &mut ws,
                &req.id,
                "Expected sessionKey, message and idempotencyKey",
            )
            .await?;
            continue;
        };
        let run_id = chat.idempotency_key;
        if chat.session_key != SESSION
            || chat.message.trim().is_empty()
            || chat.message.len() > 8192
            || run_id.trim().is_empty()
            || run_id.len() > 128
        {
            reject(&mut ws, &req.id, "Invalid text turn for agent:main:main").await?;
            continue;
        }
        if let Some(turn) = history.iter().find(|turn| turn.id == run_id) {
            if turn.user == chat.message {
                respond(&mut ws, &req.id, json!({"runId":run_id,"status":"ok"})).await?;
                final_reply(&mut ws, turn).await?;
            } else {
                reject(
                    &mut ws,
                    &req.id,
                    "Idempotency key reused with different text",
                )
                .await?;
            }
            continue;
        }
        if history.len() >= 16 {
            reject(
                &mut ws,
                &req.id,
                "Conversation full. Reconnect to start a new conversation",
            )
            .await?;
            continue;
        }
        respond(&mut ws, &req.id, json!({"runId":run_id,"status":"started"})).await?;
        let reply = gateway
            .provider
            .reply(login.as_ref(), &history, &chat.message);
        match during(&mut ws, &mut ticks, reply).await? {
            Ok(assistant) => {
                let turn = Turn {
                    id: run_id,
                    user: chat.message,
                    assistant,
                };
                final_reply(&mut ws, &turn).await?;
                history.push(turn);
            }
            Err(_) => {
                send(
                    &mut ws,
                    json!({"type":"event","event":"chat","payload":{
                        "sessionKey":SESSION,"runId":run_id,"seq":1,"state":"error",
                        "errorMessage":"Model request failed. Check model access and try again."
                    }}),
                )
                .await?;
            }
        }
    }
}
