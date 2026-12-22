#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::time::Duration;

use quay_ai::oauth::{
    CHATGPT_DYNAMIC_CLIENT_ID, CHATGPT_SCOPES, OAuthCallback, OAuthEndpoints, begin_authorization,
    exchange_code, refresh_tokens,
};
use quay_ai::provider::{
    AiHttp, ChatGptProvider, ChatMessage, ChatRequest, OpenAiCompatibleProvider, Provider,
};
use quay_ai::{AiError, ProviderKind};
use quay_mock::{AI_KEY, CHATGPT_ACCESS_TOKEN, Failure, Fixtures, MockServer};
use secrecy::{ExposeSecret, SecretString};
use serde_json::{Value, json};

const NOW: i64 = 1_797_525_667_118;

fn request(model: &str) -> ChatRequest {
    ChatRequest {
        model: model.into(),
        messages: vec![
            ChatMessage::system("You help a support desk."),
            ChatMessage::user("First [Person 1]"),
            ChatMessage::assistant("Reply"),
            ChatMessage::user("Latest message"),
        ],
        session_id: "quay-HAL-482".into(),
    }
}

#[tokio::test]
async fn chat_completions_streams_deltas_and_sends_opencode_headers() {
    let server = MockServer::start(Fixtures::standard(NOW)).await.unwrap();
    let reply = "What's happened:\n- First line.\n- Second line.\n\nOpen actions:\n- Us: Fix it";
    server.state().push_ai_reply(reply);
    let http = AiHttp::new().unwrap();
    let base = format!("{}/inference/go", server.base_url());
    let provider =
        OpenAiCompatibleProvider::new(ProviderKind::OpenCodeGo, &base, Some(SecretString::from(AI_KEY)))
            .unwrap();
    let mut deltas = Vec::new();
    let cancel = tokio_util::sync::CancellationToken::new();
    let text = http
        .stream_chat(&provider, &request("glm-5.3"), &cancel, |delta| deltas.push(delta.to_owned()))
        .await
        .unwrap();
    assert_eq!(text, reply);
    assert!(deltas.len() >= 2, "expected progressive deltas, got {deltas:?}");
    assert_eq!(deltas.concat(), reply);

    let requests = server.state().requests();
    assert_eq!(requests.len(), 1);
    let req = &requests[0];
    assert_eq!(req.method, "POST");
    assert_eq!(req.path, "/inference/go/openai/v1/chat/completions");
    assert_eq!(req.headers.get("user-agent").map(String::as_str), Some(quay_ai::QUAY_USER_AGENT));
    assert_eq!(req.headers.get("x-opencode-session").map(String::as_str), Some("quay-HAL-482"));
    assert_eq!(
        req.headers.get("authorization").map(String::as_str),
        Some(format!("Bearer {AI_KEY}").as_str())
    );
    let body: Value = serde_json::from_str(&req.body).unwrap();
    assert_eq!(body["model"], "glm-5.3");
    assert_eq!(body["stream"], true);
    let messages = body["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 4);
    assert_eq!(messages[0]["role"], "system");
    assert_eq!(messages[3]["content"], "Latest message");
    assert!(body.get("temperature").is_none());
    assert!(body.get("max_tokens").is_none());
    server.stop().await;
}

#[tokio::test]
async fn responses_streams_and_follows_chatgpt_plan_rules() {
    let server = MockServer::start(Fixtures::standard(NOW)).await.unwrap();
    server.state().push_ai_reply("Hello from ChatGPT plan");
    let http = AiHttp::new().unwrap();
    let base = format!("{}/ai-openai/v1", server.base_url());
    let provider = ChatGptProvider::new(&base, SecretString::from(CHATGPT_ACCESS_TOKEN)).unwrap();
    let mut deltas = Vec::new();
    let cancel = tokio_util::sync::CancellationToken::new();
    let text = http
        .stream_chat(&provider, &request("gpt-5.1"), &cancel, |delta| deltas.push(delta.to_owned()))
        .await
        .unwrap();
    assert_eq!(text, "Hello from ChatGPT plan");
    assert_eq!(deltas.concat(), "Hello from ChatGPT plan");
    assert!(deltas.len() >= 2);

    let req = server.state().requests().remove(0);
    assert_eq!(req.path, "/ai-openai/v1/responses");
    let body: Value = serde_json::from_str(&req.body).unwrap();
    assert_eq!(body["store"], false);
    assert_eq!(body["stream"], true);
    assert!(body.get("temperature").is_none());
    assert!(body.get("max_output_tokens").is_none());
    let input = body["input"].as_array().unwrap();
    assert_eq!(input.len(), 4);
    assert_eq!(input[0]["role"], "system");
    assert_eq!(input[2]["role"], "assistant");
    assert_eq!(input[3]["content"][0]["text"], "Latest message");
    assert_eq!(
        req.headers.get("authorization").map(String::as_str),
        Some(format!("Bearer {CHATGPT_ACCESS_TOKEN}").as_str())
    );
    server.stop().await;
}

#[tokio::test]
async fn rate_limit_retries_once_only_with_retry_after() {
    let server = MockServer::start(Fixtures::standard(NOW)).await.unwrap();
    server.state().push_ai_reply("after wait");
    server.state().fail_next(Failure::RateLimited { retry_after_secs: 0 }, 1);
    let http = AiHttp::new().unwrap();
    let base = format!("{}/inference", server.base_url());
    let provider =
        OpenAiCompatibleProvider::new(ProviderKind::OpenCodeZen, &base, Some(SecretString::from(AI_KEY)))
            .unwrap();
    let cancel = tokio_util::sync::CancellationToken::new();
    let text = http.stream_chat(&provider, &request("claude-haiku-5-5"), &cancel, |_| {}).await.unwrap();
    assert_eq!(text, "after wait");
    assert_eq!(server.state().requests().len(), 2);

    // Two rate limits: one retry, then surface the limit and stop.
    server.state().clear_requests();
    server.state().fail_next(Failure::RateLimited { retry_after_secs: 5 }, 2);
    let err = http.stream_chat(&provider, &request("claude-haiku-5-5"), &cancel, |_| {}).await.unwrap_err();
    match err {
        AiError::RateLimited { retry_after } => assert_eq!(retry_after, Some(5)),
        other => panic!("expected rate limited, got {other:?}"),
    }
    assert_eq!(server.state().requests().len(), 2);
    assert!(err.plain().contains("Try again in 5 seconds"));
    server.stop().await;
}

#[tokio::test]
async fn auth_and_allowance_errors_read_plainly() {
    let server = MockServer::start(Fixtures::standard(NOW)).await.unwrap();
    let http = AiHttp::new().unwrap();
    let base = format!("{}/inference/go", server.base_url());
    let cancel = tokio_util::sync::CancellationToken::new();
    let bad = OpenAiCompatibleProvider::new(
        ProviderKind::OpenCodeGo,
        &base,
        Some(SecretString::from("oc_sk_wrong")),
    )
    .unwrap();
    let err = http.stream_chat(&bad, &request("glm-5.3"), &cancel, |_| {}).await.unwrap_err();
    assert!(matches!(err, AiError::Unauthorized));
    assert_eq!(err.plain(), "The AI key was rejected. Check it in Settings › AI.");

    let broke = OpenAiCompatibleProvider::new(
        ProviderKind::OpenCodeGo,
        &base,
        Some(SecretString::from("oc_sk_out_of_allowance")),
    )
    .unwrap();
    let err = http.stream_chat(&broke, &request("glm-5.3"), &cancel, |_| {}).await.unwrap_err();
    assert!(err.plain().starts_with("Out of allowance"));

    let no_sub = OpenAiCompatibleProvider::new(
        ProviderKind::OpenCodeGo,
        &base,
        Some(SecretString::from("oc_sk_no_subscription")),
    )
    .unwrap();
    let err = http.stream_chat(&no_sub, &request("glm-5.3"), &cancel, |_| {}).await.unwrap_err();
    assert_eq!(err.plain(), "Your OpenCode Go subscription is not active.");

    let unknown = OpenAiCompatibleProvider::new(
        ProviderKind::OpenCodeGo,
        &base,
        Some(SecretString::from("oc_sk_unknown_model")),
    )
    .unwrap();
    let err = http.stream_chat(&unknown, &request("nope"), &cancel, |_| {}).await.unwrap_err();
    assert_eq!(err.plain(), "Model not found. Choose another model in Settings › AI.");

    // 401 from ChatGPT is distinguishable for the refresh path.
    let chatgpt = ChatGptProvider::new(
        &format!("{}/ai-openai/v1", server.base_url()),
        SecretString::from("old-access"),
    )
    .unwrap();
    let err = http.stream_chat(&chatgpt, &request("gpt-5.1"), &cancel, |_| {}).await.unwrap_err();
    assert!(matches!(err, AiError::Unauthorized));
    server.stop().await;
}

#[tokio::test]
async fn models_usage_and_zen_hides_free() {
    let server = MockServer::start(Fixtures::standard(NOW)).await.unwrap();
    let http = AiHttp::new().unwrap();
    let key = SecretString::from(AI_KEY);
    let go_base = format!("{}/inference/go", server.base_url());
    let go_models = http.list_models(ProviderKind::OpenCodeGo, &go_base, Some(&key)).await.unwrap();
    assert_eq!(go_models.len(), 4);
    assert!(go_models.iter().any(|m| m.id == "glm-5.3" && m.name == "GLM 5.3"));

    let zen_base = format!("{}/inference", server.base_url());
    let zen_models = http.list_models(ProviderKind::OpenCodeZen, &zen_base, Some(&key)).await.unwrap();
    assert_eq!(zen_models.len(), 3);
    assert!(zen_models.iter().all(|m| m.id != "big-pickle"));

    let other_models =
        http.list_models(ProviderKind::Other, &format!("{}/ai/v1", server.base_url()), None).await.unwrap();
    assert_eq!(other_models.len(), 2);

    let usage = http.opencode_go_usage(&go_base, &key).await.unwrap();
    assert_eq!(usage.rolling.percent, 12);
    assert_eq!(usage.weekly.percent, 31);
    assert_eq!(usage.monthly.percent, 18);
    assert_eq!(usage.rolling.resets_at, "2026-12-18T18:40:00.000Z");

    let bad = http
        .list_models(ProviderKind::OpenCodeGo, &go_base, Some(&SecretString::from("nope")))
        .await
        .unwrap_err();
    assert!(matches!(bad, AiError::Unauthorized));
    server.stop().await;
}

fn mock_client() -> reqwest::Client {
    reqwest::Client::builder().no_proxy().build().unwrap()
}

fn oauth_endpoints(server: &MockServer) -> OAuthEndpoints {
    OAuthEndpoints {
        authorize_url: format!("{}/api/accounts/authorize", server.base_url()),
        token_url: format!("{}/api/accounts/oauth/token", server.base_url()),
        resource: "https://api.openai.com/v1".into(),
        scopes: CHATGPT_SCOPES.into(),
    }
}

#[tokio::test]
async fn oauth_loopback_simulated_flow_exchanges_and_refreshes() {
    let server = MockServer::start(Fixtures::standard(NOW)).await.unwrap();
    let client = mock_client();
    let endpoints = oauth_endpoints(&server);
    let mut pending =
        begin_authorization(endpoints.clone(), "urn:uuid:host-test", None, None, None).await.unwrap();
    let auth = url::Url::parse(&pending.auth_url).unwrap();
    let params: std::collections::HashMap<_, _> = auth.query_pairs().into_owned().collect();
    assert_eq!(params.get("client_id").map(String::as_str), Some(CHATGPT_DYNAMIC_CLIENT_ID));
    assert_eq!(params.get("ext_agent_host_id").map(String::as_str), Some("urn:uuid:host-test"));
    let redirect = params["redirect_uri"].clone();
    let state = params["state"].clone();

    // Simulate the browser returning to the loopback listener.
    let browser_client = client.clone();
    let browser = tokio::spawn(async move {
        let mut url = url::Url::parse(&redirect).unwrap();
        url.query_pairs_mut()
            .append_pair("code", "good-code")
            .append_pair("state", &state)
            .append_pair("client_id", "oaiapp_mock")
            .append_pair(
                "scope",
                "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
            );
        let response = browser_client.get(url).send().await.unwrap();
        assert_eq!(response.status(), 200);
        let body = response.text().await.unwrap();
        assert!(body.contains("Signed in"));
        // The listener is closed afterwards.
        assert!(browser_client.get(redirect).send().await.is_err());
    });
    let callback = pending.wait_for_callback(Duration::from_secs(2)).await.unwrap();
    browser.await.unwrap();
    assert_eq!(callback.code, "good-code");
    assert_eq!(callback.client_id.as_deref(), Some("oaiapp_mock"));

    let tokens = exchange_code(&client, &pending, &callback, None).await.unwrap();
    assert_eq!(tokens.client_id, "oaiapp_mock");
    assert_eq!(tokens.email.as_deref(), Some("sam@example.com"));
    assert!(tokens.scopes.iter().any(|s| s == "chatgpt.tokens.use.direct"));
    assert_eq!(tokens.expires_in, 3600);
    assert!(!format!("{tokens:?}").contains("mock-chatgpt-access"));

    // The form body sent to the token endpoint used the issued client id.
    let requests = server.state().requests();
    let token_req = requests.iter().find(|r| r.path == "/api/accounts/oauth/token").unwrap();
    assert!(token_req.body.contains("grant_type=authorization_code"));
    assert!(token_req.body.contains("client_id=oaiapp_mock"));
    assert!(token_req.body.contains("code=good-code"));
    assert!(token_req.body.contains("code_verifier="));
    assert!(token_req.body.contains("redirect_uri=http%3A%2F%2F127.0.0.1"));

    // Refresh rotates both tokens.
    let refreshed =
        refresh_tokens(&client, &endpoints, &tokens.client_id, tokens.refresh_token.as_ref().unwrap())
            .await
            .unwrap();
    assert_eq!(refreshed.access_token.expose_secret(), "mock-chatgpt-access-2");
    assert_eq!(refreshed.refresh_token.as_ref().unwrap().expose_secret(), "mock-chatgpt-refresh-2");

    // Reusing the rotated-out refresh token fails with "sign in again".
    let old = refresh_tokens(&client, &endpoints, &tokens.client_id, tokens.refresh_token.as_ref().unwrap())
        .await
        .unwrap_err();
    assert!(matches!(old, AiError::SignInRequired));

    // Revoking at the provider also asks for a fresh sign-in.
    server.state().revoke_chatgpt_tokens();
    let revoked =
        refresh_tokens(&client, &endpoints, &tokens.client_id, refreshed.refresh_token.as_ref().unwrap())
            .await
            .unwrap_err();
    assert!(matches!(revoked, AiError::SignInRequired));
    server.stop().await;
}

#[tokio::test]
async fn oauth_denied_and_mismatched_state_do_not_exchange() {
    let server = MockServer::start(Fixtures::standard(NOW)).await.unwrap();
    let client = mock_client();

    // Mismatched state on a real callback.
    let mut pending =
        begin_authorization(oauth_endpoints(&server), "urn:uuid:h", None, None, None).await.unwrap();
    let redirect = pending.redirect_uri.clone();
    let browser_client = client.clone();
    let browser = tokio::spawn(async move {
        let url = format!("{redirect}?code=abc&state=wrong");
        let response = browser_client.get(url).send().await.unwrap();
        assert_eq!(response.status(), 400);
    });
    let err = pending.wait_for_callback(Duration::from_secs(2)).await.unwrap_err();
    browser.await.unwrap();
    assert!(matches!(err, AiError::OAuth(_)));

    // Access denied with the right state.
    let mut pending =
        begin_authorization(oauth_endpoints(&server), "urn:uuid:h", Some("oaiapp_old"), None, None)
            .await
            .unwrap();
    let redirect = pending.redirect_uri.clone();
    let state = pending.state.clone();
    let browser_client = client.clone();
    let browser = tokio::spawn(async move {
        let url = format!("{redirect}?error=access_denied&state={state}");
        let _ = browser_client.get(url).send().await.unwrap();
    });
    let err = pending.wait_for_callback(Duration::from_secs(2)).await.unwrap_err();
    browser.await.unwrap();
    assert!(matches!(err, AiError::OAuthDenied));
    assert!(server.state().requests().iter().all(|r| r.path != "/api/accounts/oauth/token"));

    // A callback returning a different client id than the retained one is rejected.
    let callback =
        OAuthCallback { code: "good-code".into(), client_id: Some("oaiapp_other".into()), scope: None };
    let err = exchange_code(&client, &pending, &callback, Some("oaiapp_old")).await.unwrap_err();
    assert!(matches!(err, AiError::OAuth(_)));
    server.stop().await;
}

#[tokio::test]
async fn oauth_initial_registration_requires_issued_client_id() {
    let server = MockServer::start(Fixtures::standard(NOW)).await.unwrap();
    let client = mock_client();
    let pending =
        begin_authorization(oauth_endpoints(&server), "urn:uuid:h", None, None, None).await.unwrap();
    let callback = OAuthCallback { code: "good-code".into(), client_id: None, scope: None };
    let err = exchange_code(&client, &pending, &callback, None).await.unwrap_err();
    assert!(matches!(err, AiError::OAuth(_)));
    let bad = OAuthCallback { code: "bad-code".into(), client_id: Some("oaiapp_mock".into()), scope: None };
    let err = exchange_code(&client, &pending, &bad, None).await.unwrap_err();
    assert!(matches!(err, AiError::SignInRequired));
    server.stop().await;
}

#[test]
fn json_bodies_never_include_temperature_for_other_provider() {
    let p = OpenAiCompatibleProvider::new(ProviderKind::Other, "http://127.0.0.1:1/v1", None).unwrap();
    let body = quay_ai::provider::chat_body(p.wire(), &request("qwen3:14b"));
    assert_eq!(body["stream"], true);
    assert_eq!(body["model"], "qwen3:14b");
    assert!(body.get("temperature").is_none());
    let _ = json!({});
}
