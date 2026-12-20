mod login;
mod model;
mod protocol;

use anyhow::{Result, ensure};
use axum::{
    Router,
    extract::ws::{WebSocketUpgrade, rejection::WebSocketUpgradeRejection},
    response::{Html, IntoResponse},
    routing::get,
};
use std::{env, net::IpAddr, sync::Arc, time::Instant};

struct Gateway {
    token: String,
    provider: model::Provider,
    started: Instant,
}

#[tokio::main(worker_threads = 2)]
async fn main() -> Result<()> {
    let bind: IpAddr = env::var("OPENCLAW_GATEWAY_BIND")
        .unwrap_or_else(|_| "127.0.0.1".into())
        .parse()?;
    let port: u16 = env::var("PORT")
        .unwrap_or_else(|_| "18789".into())
        .parse()?;
    ensure!(port != 0, "Choose a nonzero PORT");
    let token = env::var("OPENCLAW_GATEWAY_TOKEN").unwrap_or_default();
    ensure!(
        token.len() >= 32 && !token.chars().any(char::is_whitespace),
        "Set OPENCLAW_GATEWAY_TOKEN to a random secret of at least 32 characters"
    );
    let gateway = Arc::new(Gateway {
        token,
        provider: model::Provider::configured()?,
        started: Instant::now(),
    });
    let app = Router::new()
        .route("/chat", get(chat_page))
        .route("/health", get(|| async { "ok" }))
        .route(
            "/",
            get(
                move |upgrade: Result<WebSocketUpgrade, WebSocketUpgradeRejection>| async move {
                    let Ok(ws) = upgrade else {
                        return chat_page().await.into_response();
                    };
                    ws.max_frame_size(protocol::MAX_PAYLOAD)
                        .max_message_size(protocol::MAX_PAYLOAD)
                        .on_upgrade(move |socket| async move {
                            let _ = protocol::serve(socket, &gateway).await;
                        })
                },
            ),
        );
    let listener = tokio::net::TcpListener::bind((bind, port)).await?;
    println!(
        "OpenClaw WASIX gateway listening on {}",
        std::net::SocketAddr::new(bind, port)
    );
    axum::serve(listener, app).await?;
    Ok(())
}

async fn chat_page() -> impl IntoResponse {
    let policy = concat!(
        "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; ",
        "form-action 'none'; connect-src 'self'; ",
        "style-src 'unsafe-inline'; script-src 'unsafe-inline'"
    );
    (
        [
            ("cache-control", "no-store"),
            ("x-frame-options", "DENY"),
            ("x-content-type-options", "nosniff"),
            ("content-security-policy", policy),
        ],
        Html(include_str!("../chat.html")),
    )
}
