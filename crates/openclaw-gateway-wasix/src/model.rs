use crate::login::Login;
use anyhow::{Context, Result, bail, ensure};
use reqwest::{Client, Response, redirect};
use serde_json::{Value, json};
use std::{env, time::Duration};

const INSTRUCTIONS: &str = "You are an OpenClaw assistant. Answer the user concisely. You have no tools or access to files.";
const MAX_RESPONSE: usize = 2 * 1024 * 1024;

#[derive(serde::Serialize)]
struct Prompt<'a> {
    model: &'a str,
    stream: bool,
    store: bool,
    instructions: &'static str,
    input: Vec<Value>,
}

fn input(role: &str, text: &str, local: bool) -> Value {
    if local {
        return json!({"role":role,"content":text});
    }
    let kind = if role == "user" {
        "input_text"
    } else {
        "output_text"
    };
    json!({"type":"message","role":role,"content":[{"type":kind,"text":text}]})
}

pub struct Provider {
    pub http: Client,
    model: String,
    local_port: Option<u16>,
}

pub struct Turn {
    pub id: String,
    pub user: String,
    pub assistant: String,
}

impl Provider {
    pub fn configured() -> Result<Self> {
        let local_port = env::var("OPENCLAW_LOCAL_MODEL_PORT")
            .ok()
            .map(|s| s.parse::<u16>())
            .transpose()?;
        let model = env::var("OPENAI_MODEL").unwrap_or_else(|_| {
            if local_port.is_some() {
                "local"
            } else {
                "gpt-5.5"
            }
            .into()
        });
        ensure!(!model.trim().is_empty(), "OPENAI_MODEL is empty");
        let mut builder = Client::builder()
            .no_proxy()
            .redirect(redirect::Policy::none())
            .user_agent(concat!("openclaw/", env!("CARGO_PKG_VERSION")))
            .timeout(Duration::from_secs(75));
        if let Ok(proxy) = env::var("OPENCLAW_HTTPS_PROXY") {
            let url = reqwest::Url::parse(&proxy)?;
            ensure!(
                matches!(url.scheme(), "http" | "https")
                    && url.has_host()
                    && url.username().is_empty()
                    && url.password().is_none()
                    && url.query().is_none()
                    && url.fragment().is_none()
                    && url.path() == "/",
                "Expected a proxy origin"
            );
            builder = builder.proxy(reqwest::Proxy::https(url)?);
            if let Ok(pem) = env::var("OPENCLAW_PROXY_CA_PEM") {
                builder =
                    builder.add_root_certificate(reqwest::Certificate::from_pem(pem.as_bytes())?);
            }
        }
        let http = builder.build()?;
        Ok(Self {
            http,
            model,
            local_port,
        })
    }

    pub fn needs_login(&self) -> bool {
        self.local_port.is_none()
    }

    pub async fn reply(
        &self,
        login: Option<&Login>,
        history: &[Turn],
        message: &str,
    ) -> Result<String> {
        let mut messages = Vec::new();
        let local = self.local_port.is_some();
        for turn in history {
            messages.push(input("user", &turn.user, local));
            messages.push(input("assistant", &turn.assistant, local));
        }
        messages.push(input("user", message, local));
        let request = if let Some(port) = self.local_port {
            messages.insert(0, json!({"role":"system","content":INSTRUCTIONS}));
            self.http.post(format!("http://127.0.0.1:{port}/v1/chat/completions"))
                .json(&json!({"model":self.model,"messages":messages,"temperature":0,"max_tokens":512}))
        } else {
            let login = login.context("Sign in first")?;
            let mut request = self
                .http
                .post("https://chatgpt.com/backend-api/codex/responses")
                .bearer_auth(&login.access_token)
                .header("ChatGPT-Account-ID", &login.account_id)
                .header("originator", "openclaw")
                .header("Accept", "text/event-stream")
                .header("Accept-Encoding", "identity");
            if let Some(route) = login.routing {
                request = request.header("X-OpenAI-Account-Routing-Override", route);
            }
            request.json(&Prompt {
                model: &self.model,
                stream: true,
                store: false,
                instructions: INSTRUCTIONS,
                input: messages,
            })
        };
        let body = read_response(request.send().await?).await?;
        let text = if self.needs_login() {
            response_text(std::str::from_utf8(&body)?)?
        } else {
            let value: Value = serde_json::from_slice(&body)?;
            value["choices"][0]["message"]["content"]
                .as_str()
                .context("No reply")?
                .to_owned()
        };
        ensure!(
            !text.trim().is_empty() && text.len() <= 16384,
            "Invalid reply length"
        );
        Ok(text)
    }
}

async fn read_response(mut response: Response) -> Result<Vec<u8>> {
    ensure!(response.status().is_success(), "Model request failed");
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        ensure!(
            bytes.len() + chunk.len() <= MAX_RESPONSE,
            "Response too large"
        );
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn response_text(stream: &str) -> Result<String> {
    let mut text = String::new();
    let mut final_text = None;
    for data in stream.lines().filter_map(|line| line.strip_prefix("data:")) {
        let event: Value = serde_json::from_str(data.trim())?;
        match event["type"].as_str() {
            Some("response.output_text.delta") => {
                text.push_str(event["delta"].as_str().context("Missing text")?);
            }
            Some("response.output_item.done") => {
                let item = &event["item"];
                if item["role"] == "assistant" && item["phase"] != "commentary" {
                    let body: String = item["content"]
                        .as_array()
                        .context("Invalid message")?
                        .iter()
                        .filter(|v| v["type"] == "output_text")
                        .filter_map(|v| v["text"].as_str())
                        .collect();
                    if !body.is_empty() {
                        final_text = Some(body);
                    }
                }
            }
            Some("response.completed" | "response.done") => {
                let status = &event["response"]["status"];
                ensure!(
                    status.is_null() || status == "completed",
                    "Incomplete response"
                );
                return Ok(final_text.unwrap_or(text));
            }
            Some("error" | "response.failed" | "response.incomplete") => bail!("Model failed"),
            _ => {}
        }
    }
    bail!("Incomplete model response")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn final_message_takes_precedence_over_deltas() {
        let response = r#"data: {"type":"response.output_text.delta","delta":"Wait"}
data: {"type":"response.output_item.done","item":{"role":"assistant","phase":"final_answer","content":[{"type":"output_text","text":"Done"}]}}
data: {"type":"response.completed"}"#;
        assert_eq!(response_text(response).unwrap(), "Done");
    }

    #[test]
    fn requires_completed_response() {
        let partial = "data: {\"type\":\"response.output_text.delta\",\"delta\":\"Hello\"}\r\n\r\n";
        assert!(response_text(partial).is_err());
        assert!(
            response_text(&format!("{partial}data: {{\"type\":\"response.failed\"}}")).is_err()
        );
        let stream = format!("{partial}{partial}data: {{\"type\":\"response.completed\"}}\n\n");
        assert_eq!(response_text(&stream).unwrap(), "HelloHello");
    }
}
