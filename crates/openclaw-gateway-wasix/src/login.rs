use anyhow::{Context, Result, anyhow, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::{Client, RequestBuilder, Response, StatusCode};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::time::{Instant, sleep, timeout_at};

const CLIENT_ID: &str = "app_EMoamEEZ73f0CkXaXp7hrann";
const WINDOW: Duration = Duration::from_secs(15 * 60);
const INVALID: &str = "Invalid ChatGPT authorization response";

pub struct Challenge {
    pub user_code: String,
    device_auth_id: String,
    interval: Duration,
    deadline: Instant,
}

pub struct Login {
    pub access_token: String,
    pub account_id: String,
    pub routing: Option<&'static str>,
}

async fn send(request: RequestBuilder) -> Result<Response> {
    request
        .header("originator", "openclaw")
        .header("user-agent", "openclaw")
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .map_err(|_| anyhow!("ChatGPT authorization request failed"))
}

async fn read(mut response: Response) -> Result<Value> {
    ensure!(
        response.status().is_success(),
        "ChatGPT authorization denied"
    );
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| anyhow!(INVALID))? {
        ensure!(chunk.len() <= 256 * 1024 - bytes.len(), INVALID);
        bytes.extend_from_slice(&chunk);
    }
    let body: Value = serde_json::from_slice(&bytes).map_err(|_| anyhow!(INVALID))?;
    ensure!(body["error"].is_null(), INVALID);
    Ok(body)
}

fn field(value: &Value) -> Result<&str> {
    value
        .as_str()
        .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_graphic()))
        .context(INVALID)
}

fn challenge(body: &Value) -> Result<Challenge> {
    let user_code = field(body.get("user_code").unwrap_or(&body["usercode"]))?;
    ensure!(
        user_code.len() <= 128
            && user_code
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-'),
        INVALID
    );
    let interval = body["interval"]
        .as_u64()
        .or_else(|| body["interval"].as_str()?.trim().parse().ok())
        .filter(|seconds| *seconds > 0)
        .unwrap_or(5);
    Ok(Challenge {
        user_code: user_code.to_owned(),
        device_auth_id: field(&body["device_auth_id"])?.to_owned(),
        interval: Duration::from_secs(interval.min(WINDOW.as_secs())),
        deadline: Instant::now() + WINDOW,
    })
}

pub async fn start(http: &Client) -> Result<Challenge> {
    let request = http
        .post("https://auth.openai.com/api/accounts/deviceauth/usercode")
        .json(&json!({"client_id": CLIENT_ID}));
    challenge(&read(send(request).await?).await?)
}

pub async fn complete(http: &Client, challenge: Challenge) -> Result<Login> {
    timeout_at(challenge.deadline, poll_and_exchange(http, challenge))
        .await
        .map_err(|_| anyhow!("ChatGPT device code expired"))?
}

async fn poll_and_exchange(http: &Client, challenge: Challenge) -> Result<Login> {
    let poll = json!({
        "device_auth_id": challenge.device_auth_id,
        "user_code": challenge.user_code,
    });
    let code = loop {
        let request = http
            .post("https://auth.openai.com/api/accounts/deviceauth/token")
            .json(&poll);
        let response = send(request).await?;
        match response.status() {
            StatusCode::FORBIDDEN | StatusCode::NOT_FOUND => {
                drop(response);
                sleep(challenge.interval).await;
            }
            _ => break read(response).await?,
        }
    };
    let request = http.post("https://auth.openai.com/oauth/token").form(&[
        ("grant_type", "authorization_code"),
        ("client_id", CLIENT_ID),
        ("code", field(&code["authorization_code"])?),
        ("code_verifier", field(&code["code_verifier"])?),
        (
            "redirect_uri",
            "https://auth.openai.com/deviceauth/callback",
        ),
    ]);
    let mut session = login(&read(send(request).await?).await?)?;
    let request = http
        .get("https://chatgpt.com/backend-api/wham/accounts/check")
        .bearer_auth(&session.access_token)
        .header("ChatGPT-Account-ID", &session.account_id);
    let body = read(send(request).await?).await?;
    session.routing = route(&body, &session.account_id)?;
    Ok(session)
}

fn route(body: &Value, id: &str) -> Result<Option<&'static str>> {
    let accounts = &body["accounts"];
    let (entry, workspace) = if let Some(list) = accounts.as_array() {
        let mut selected = list.iter().filter(|item| item["id"] == id);
        let entry = selected.next().context(INVALID)?;
        ensure!(selected.next().is_none(), INVALID);
        (entry, entry)
    } else {
        let order = body["account_ordering"].as_array().context(INVALID)?;
        ensure!(order.iter().filter(|key| *key == id).count() == 1, INVALID);
        let entry = &accounts[id];
        ensure!(entry["account"]["account_id"] == id, INVALID);
        (entry, &entry["account"])
    };
    ensure!(
        matches!(
            entry.get("can_access_with_session"),
            None | Some(Value::Bool(true))
        ),
        INVALID
    );
    for flag in ["is_deactivated", "is_fedramp_compliant_workspace"] {
        ensure!(
            matches!(workspace.get(flag), None | Some(Value::Bool(false))),
            INVALID
        );
    }
    ensure!(
        matches!(
            workspace["workspace_backend_origin"].as_str(),
            Some("https://chatgpt.com" | "https://chatgpt.com/" | "NO_CONSTRAINT")
        ),
        INVALID
    );
    match workspace["account_routing_override"].as_str() {
        Some("NO_CONSTRAINT") => Ok(None),
        Some("us") => Ok(Some("us")),
        Some("us_cr") => Ok(Some("us_cr")),
        _ => Err(anyhow!(INVALID)),
    }
}

fn account_id(token: &str) -> Result<String> {
    let mut parts = token.split('.');
    let (Some(header), Some(payload), Some(signature), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err(anyhow!(INVALID));
    };
    ensure!(!header.is_empty() && !signature.is_empty(), INVALID);
    let bytes = URL_SAFE_NO_PAD
        .decode(payload)
        .map_err(|_| anyhow!(INVALID))?;
    let claims: Value = serde_json::from_slice(&bytes).map_err(|_| anyhow!(INVALID))?;
    let auth = &claims["https://api.openai.com/auth"];
    ensure!(
        matches!(
            auth.get("chatgpt_account_is_fedramp"),
            None | Some(Value::Bool(false))
        ),
        "Unsupported ChatGPT account routing"
    );
    let id = field(&auth["chatgpt_account_id"])?;
    ensure!(id != "default" && id.len() <= 256, INVALID);
    Ok(id.to_owned())
}

fn login(reply: &Value) -> Result<Login> {
    let token = field(&reply["access_token"])?;
    let account = account_id(token)?;
    if let Some(id_token) = reply.get("id_token") {
        ensure!(account_id(field(id_token)?)? == account, INVALID);
    }
    Ok(Login {
        access_token: token.to_owned(),
        account_id: account,
        routing: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uses_only_the_selected_workspace() {
        let mut body = json!({"accounts":[{"id":"one","workspace_backend_origin":"NO_CONSTRAINT","account_routing_override":"us"}]});
        assert_eq!(route(&body, "one").unwrap(), Some("us"));
        assert!(route(&body, "two").is_err());
        body["accounts"][0]["workspace_backend_origin"] = json!("https://example.org");
        assert!(route(&body, "one").is_err());
    }

    #[test]
    fn parses_device_code_and_bounds_polling() {
        let mut body = json!({"usercode":"ABCD-1234", "device_auth_id":"test", "interval":"8"});
        assert_eq!(challenge(&body).unwrap().interval.as_secs(), 8);
        body["interval"] = json!(0);
        assert_eq!(challenge(&body).unwrap().interval.as_secs(), 5);
        body["interval"] = json!(u64::MAX);
        assert_eq!(challenge(&body).unwrap().interval, WINDOW);
        body["usercode"] = json!("bad\ncode");
        assert!(challenge(&body).is_err());
    }

    #[test]
    fn rejects_inconsistent_or_unsupported_accounts() {
        let token = |id: &str, restricted: bool| {
            let claims = json!({"https://api.openai.com/auth": {
                "chatgpt_account_id": id, "chatgpt_account_is_fedramp": restricted
            }});
            format!("test.{}.test", URL_SAFE_NO_PAD.encode(claims.to_string()))
        };
        let mut reply = json!({"access_token": token("one", false), "refresh_token": "discard"});
        assert_eq!(login(&reply).unwrap().account_id, "one");
        reply["id_token"] = json!(token("two", false));
        assert!(login(&reply).is_err());
        reply["id_token"] = json!(token("one", true));
        assert!(login(&reply).is_err());
        assert!(login(&json!({"access_token": "invalid"})).is_err());
    }
}
