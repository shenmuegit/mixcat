use http_body_util::{BodyExt, Full, LengthLimitError, Limited};
use hyper::{
    body::{Bytes, Incoming},
    server::conn::http1,
    service::service_fn,
    Request, Response, StatusCode,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde_json::{json, Value};
use std::{
    convert::Infallible,
    net::{Ipv4Addr, TcpListener},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    thread,
    time::Duration,
};
use tokio::{net::TcpListener as AsyncListener, task::JoinSet};

type HttpResponse = Response<Full<Bytes>>;
const MAX_BODY_BYTES: usize = 1024 * 1024;
const PROTOCOL_VERSIONS: &[&str] = &[
    "2025-11-25",
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
    "2024-10-07",
];

pub trait McpHandler: Send + 'static {
    fn tools(&self) -> Vec<Value>;
    fn call(&self, name: &str, arguments: Value, meta: Value) -> Result<Value, Value>;
    fn unavailable(&self, _name: &str) -> Result<Value, Value> {
        Err(json!({"code":-32602,"message":"Tool is not available to this node."}))
    }
}

pub struct McpServer {
    pub url: String,
    stopping: Arc<AtomicBool>,
    worker: Option<thread::JoinHandle<()>>,
}

impl McpServer {
    pub fn start<H: McpHandler>(
        resolve: impl Fn(&str) -> Option<H> + Send + Sync + 'static,
    ) -> Result<Self, String> {
        let listener =
            TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).map_err(|error| error.to_string())?;
        let authority = listener
            .local_addr()
            .map_err(|error| error.to_string())?
            .to_string();
        listener
            .set_nonblocking(true)
            .map_err(|error| error.to_string())?;
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|error| error.to_string())?;
        let stopping = Arc::new(AtomicBool::new(false));
        let stop = Arc::clone(&stopping);
        let resolve = Arc::new(resolve);
        let expected_host: Arc<str> = Arc::from(authority.clone());
        let worker = thread::Builder::new()
            .name("mixcat-mcp-http".into())
            .spawn(move || {
                runtime.block_on(async move {
                    let Ok(listener) = AsyncListener::from_std(listener) else {
                        return;
                    };
                    let mut connections = JoinSet::new();
                    while !stop.load(Ordering::Acquire) {
                        if let Ok(Ok((stream, _))) =
                            tokio::time::timeout(Duration::from_millis(25), listener.accept()).await
                        {
                            let resolve = Arc::clone(&resolve);
                            let expected_host = Arc::clone(&expected_host);
                            let service = service_fn(move |request| {
                                handle(request, Arc::clone(&resolve), Arc::clone(&expected_host))
                            });
                            connections.spawn(async move {
                                let _ = http1::Builder::new()
                                    .keep_alive(false)
                                    .timer(TokioTimer::new())
                                    .header_read_timeout(Duration::from_secs(30))
                                    .serve_connection(TokioIo::new(stream), service)
                                    .await;
                            });
                        }
                        while connections.try_join_next().is_some() {}
                    }
                    connections.abort_all();
                    while connections.join_next().await.is_some() {}
                });
            })
            .map_err(|error| error.to_string())?;
        Ok(Self {
            url: format!("http://{authority}/mcp"),
            stopping,
            worker: Some(worker),
        })
    }
}

impl Drop for McpServer {
    fn drop(&mut self) {
        self.stopping.store(true, Ordering::Release);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

fn response(status: StatusCode, value: Value) -> HttpResponse {
    Response::builder()
        .status(status)
        .header("Content-Type", "application/json")
        .header("Connection", "close")
        .header("Cache-Control", "no-store")
        .body(Full::new(Bytes::from(value.to_string())))
        .unwrap()
}

fn single_header<'a>(headers: &'a hyper::HeaderMap, name: &str) -> Option<&'a str> {
    let mut values = headers.get_all(name).iter();
    let value = values.next()?;
    if values.next().is_some() {
        return None;
    }
    value.to_str().ok()
}

async fn handle<H: McpHandler>(
    request: Request<Incoming>,
    resolve: Arc<impl Fn(&str) -> Option<H> + Send + Sync + 'static>,
    host: Arc<str>,
) -> Result<HttpResponse, Infallible> {
    let headers = request.headers();
    if single_header(headers, "host") != Some(host.as_ref())
        || (headers.contains_key("origin")
            && single_header(headers, "origin") != Some(format!("http://{host}").as_str()))
    {
        return Ok(response(
            StatusCode::FORBIDDEN,
            json!({"error":"Host or Origin is not allowed."}),
        ));
    }
    if request.uri().to_string() != "/mcp" {
        return Ok(response(
            StatusCode::NOT_FOUND,
            json!({"error":"Not found."}),
        ));
    }
    if request.method() != hyper::Method::POST {
        return Ok(response(
            StatusCode::METHOD_NOT_ALLOWED,
            json!({"error":"Method not allowed."}),
        ));
    }
    let token = single_header(headers, "authorization").and_then(|value| {
        let (scheme, token) = value.split_once(' ')?;
        (scheme.eq_ignore_ascii_case("bearer")
            && !token.is_empty()
            && !token.chars().any(char::is_whitespace))
        .then_some(token.to_owned())
    });
    let Some(token) = token else {
        return Ok(response(
            StatusCode::UNAUTHORIZED,
            json!({"error":"Authentication required."}),
        ));
    };
    let handler = match tokio::task::spawn_blocking(move || resolve(&token)).await {
        Ok(Some(handler)) => handler,
        Ok(None) => {
            return Ok(response(
                StatusCode::UNAUTHORIZED,
                json!({"error":"Authentication required."}),
            ))
        }
        Err(_) => {
            return Ok(response(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({"error":"MCP request failed."}),
            ))
        }
    };
    if !single_header(headers, "content-type").is_some_and(|value| {
        value
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .eq_ignore_ascii_case("application/json")
    }) {
        return Ok(response(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            json!({"error":"Content-Type must be application/json."}),
        ));
    }
    if single_header(headers, "content-length")
        .and_then(|value| value.parse::<u64>().ok())
        .is_some_and(|length| length > MAX_BODY_BYTES as u64)
    {
        return Ok(response(
            StatusCode::PAYLOAD_TOO_LARGE,
            json!({"error":"Request body is too large."}),
        ));
    }
    let accept = headers
        .get_all("accept")
        .iter()
        .filter_map(|value| value.to_str().ok())
        .collect::<Vec<_>>()
        .join(",");
    let protocol = single_header(headers, "mcp-protocol-version").map(str::to_owned);
    let has_protocol = headers.contains_key("mcp-protocol-version");
    let body = match Limited::new(request.into_body(), MAX_BODY_BYTES)
        .collect()
        .await
    {
        Ok(body) => body.to_bytes(),
        Err(error) if error.downcast_ref::<LengthLimitError>().is_some() => {
            return Ok(response(
                StatusCode::PAYLOAD_TOO_LARGE,
                json!({"error":"Request body is too large."}),
            ))
        }
        Err(_) => {
            return Ok(response(
                StatusCode::BAD_REQUEST,
                json!({"error":"Invalid request body."}),
            ))
        }
    };
    let Ok(message) = serde_json::from_slice::<Value>(&body) else {
        return Ok(response(
            StatusCode::BAD_REQUEST,
            json!({"error":"Invalid JSON."}),
        ));
    };
    if !accept.contains("application/json") || !accept.contains("text/event-stream") {
        return Ok(rpc_error(
            StatusCode::NOT_ACCEPTABLE,
            -32000,
            "Client must accept both application/json and text/event-stream.",
        ));
    }
    let messages = match message {
        Value::Array(messages) if messages.len() > 100 => {
            return Ok(rpc_error(
                StatusCode::BAD_REQUEST,
                -32600,
                "Batch must not exceed 100 messages.",
            ))
        }
        Value::Array(messages) => messages,
        message => vec![message],
    };
    if !messages.iter().all(valid_message) {
        return Ok(rpc_error(
            StatusCode::BAD_REQUEST,
            -32700,
            "Invalid JSON-RPC message.",
        ));
    }
    let initializing = messages.iter().any(|message| {
        message["method"] == "initialize"
            && message.get("id").is_some()
            && valid_initialize(message.get("params"))
    });
    if initializing && messages.len() > 1 {
        return Ok(rpc_error(
            StatusCode::BAD_REQUEST,
            -32600,
            "Only one initialization request is allowed.",
        ));
    }
    if !initializing
        && has_protocol
        && !protocol
            .as_deref()
            .is_some_and(|value| PROTOCOL_VERSIONS.contains(&value))
    {
        return Ok(rpc_error(
            StatusCode::BAD_REQUEST,
            -32000,
            "Unsupported protocol version.",
        ));
    }
    if !messages
        .iter()
        .any(|message| message.get("method").is_some() && message.get("id").is_some())
    {
        return Ok(Response::builder()
            .status(StatusCode::ACCEPTED)
            .header("Connection", "close")
            .header("Cache-Control", "no-store")
            .body(Full::new(Bytes::new()))
            .unwrap());
    }
    let result = tokio::task::spawn_blocking(move || {
        let tools = handler.tools();
        let mut replies = messages
            .into_iter()
            .filter(|message| message.get("method").is_some() && message.get("id").is_some())
            .map(|message| dispatch(&handler, &tools, message))
            .collect::<Vec<_>>();
        response(
            StatusCode::OK,
            if replies.len() == 1 {
                replies.remove(0)
            } else {
                Value::Array(replies)
            },
        )
    })
    .await
    .unwrap_or_else(|_| {
        response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({"error":"MCP request failed."}),
        )
    });
    Ok(result)
}

fn rpc_error(status: StatusCode, code: i64, message: &str) -> HttpResponse {
    response(
        status,
        json!({"jsonrpc":"2.0","id":null,"error":{"code":code,"message":message}}),
    )
}

fn valid_id(value: &Value) -> bool {
    value.is_string()
        || value
            .as_f64()
            .is_some_and(|number| number.fract() == 0.0 && number.abs() <= 9_007_199_254_740_991.0)
}

fn valid_params(params: Option<&Value>) -> bool {
    let Some(params) = params else {
        return true;
    };
    let Some(params) = params.as_object() else {
        return false;
    };
    let Some(meta) = params.get("_meta") else {
        return true;
    };
    let Some(meta) = meta.as_object() else {
        return false;
    };
    if meta
        .get("progressToken")
        .is_some_and(|token| !valid_id(token))
    {
        return false;
    }
    if meta
        .get("io.modelcontextprotocol/related-task")
        .is_some_and(|task| !task.is_object() || !task["taskId"].is_string())
    {
        return false;
    }
    true
}

fn valid_message(message: &Value) -> bool {
    let Some(fields) = message.as_object() else {
        return false;
    };
    if message["jsonrpc"] != "2.0" {
        return false;
    }
    if let Some(method) = fields.get("method") {
        return method.is_string()
            && fields.get("id").is_none_or(valid_id)
            && valid_params(fields.get("params"))
            && fields
                .keys()
                .all(|key| matches!(key.as_str(), "jsonrpc" | "id" | "method" | "params"));
    }
    if let Some(result) = fields.get("result") {
        return fields.get("id").is_some_and(valid_id)
            && result.is_object()
            && valid_params(Some(result))
            && fields
                .keys()
                .all(|key| matches!(key.as_str(), "jsonrpc" | "id" | "result"));
    }
    if let Some(error) = fields.get("error") {
        return fields.get("id").is_none_or(valid_id)
            && error.is_object()
            && error["code"].as_f64().is_some_and(|number| {
                number.fract() == 0.0 && number.abs() <= 9_007_199_254_740_991.0
            })
            && error["message"].is_string()
            && fields
                .keys()
                .all(|key| matches!(key.as_str(), "jsonrpc" | "id" | "error"));
    }
    false
}

fn valid_initialize(params: Option<&Value>) -> bool {
    params.is_some_and(|params| {
        params["protocolVersion"].is_string()
            && params["capabilities"].is_object()
            && params["clientInfo"].is_object()
            && params["clientInfo"]["name"].is_string()
            && params["clientInfo"]["version"].is_string()
    })
}

fn valid_call(params: Option<&Value>) -> bool {
    params.is_some_and(|params| {
        params["name"].is_string()
            && params.get("arguments").is_none_or(Value::is_object)
            && params
                .get("task")
                .is_none_or(|task| task.is_object() && task.get("ttl").is_none_or(Value::is_number))
    })
}

fn dispatch(handler: &impl McpHandler, tools: &[Value], message: Value) -> Value {
    let id = message["id"].clone();
    let params = message.get("params");
    let invalid = || Err(json!({"code":-32602,"message":"Invalid request params."}));
    let outcome = match message["method"].as_str().unwrap_or("") {
        "initialize" if valid_initialize(params) => {
            let requested = message["params"]["protocolVersion"].as_str().unwrap();
            let version = if PROTOCOL_VERSIONS.contains(&requested) {
                requested
            } else {
                PROTOCOL_VERSIONS[0]
            };
            Ok(
                json!({"protocolVersion":version,"capabilities":{"tools":{}},"serverInfo":{"name":"mixcat","version":"0.1.0"}}),
            )
        }
        "initialize" => invalid(),
        "ping" => Ok(json!({})),
        "tools/list"
            if !params.is_some_and(|params| {
                params
                    .get("cursor")
                    .is_some_and(|cursor| !cursor.is_string())
            }) =>
        {
            Ok(json!({"tools":tools}))
        }
        "tools/list" => invalid(),
        "tools/call" if valid_call(params) => {
            let name = message["params"]["name"].as_str().unwrap();
            if tools.iter().any(|tool| tool["name"] == name) {
                handler.call(
                    name,
                    message["params"]
                        .get("arguments")
                        .cloned()
                        .unwrap_or_else(|| json!({})),
                    message["params"]
                        .get("_meta")
                        .cloned()
                        .unwrap_or_else(|| json!({})),
                )
            } else {
                handler.unavailable(name)
            }
        }
        "tools/call" => invalid(),
        _ => Err(json!({"code":-32601,"message":"Method not found"})),
    };
    match outcome {
        Ok(result) => json!({"jsonrpc":"2.0","id":id,"result":result}),
        Err(error) => json!({"jsonrpc":"2.0","id":id,"error":error}),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader, Read, Write},
        net::TcpStream,
        sync::{Arc, Mutex},
        time::Duration,
    };

    #[derive(Clone)]
    struct Handler {
        node: &'static str,
        calls: Arc<Mutex<Vec<Value>>>,
    }

    impl McpHandler for Handler {
        fn tools(&self) -> Vec<Value> {
            vec![json!({"name":"get_project_context","inputSchema":{"type":"object"}})]
        }
        fn call(&self, name: &str, arguments: Value, meta: Value) -> Result<Value, Value> {
            self.calls
                .lock()
                .unwrap()
                .push(json!({"node":self.node,"name":name,"arguments":arguments,"meta":meta}));
            Ok(
                json!({"content":[{"type":"text","text":self.node}],"structuredContent":{"node":self.node,"echo":arguments}}),
            )
        }
    }

    struct Response {
        status: u16,
        headers: String,
        body: String,
    }

    fn request(url: &str, token: &str, body: Value) -> Response {
        wire_request(url, "POST", "/mcp", token, "", &body.to_string(), None)
    }

    fn wire_request(
        url: &str,
        method: &str,
        path: &str,
        token: &str,
        extra: &str,
        body: &str,
        replacement: Option<(&str, &str)>,
    ) -> Response {
        let authority = url
            .strip_prefix("http://")
            .unwrap()
            .strip_suffix("/mcp")
            .unwrap();
        let mut socket = TcpStream::connect(authority).unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let mut headers = format!("{method} {path} HTTP/1.1\r\nHost: {authority}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: {}\r\n{extra}", body.len());
        if let Some((before, after)) = replacement {
            headers = headers.replace(before, after);
        }
        socket
            .write_all(format!("{headers}\r\n{body}").as_bytes())
            .unwrap();
        read_response(socket).unwrap()
    }

    // A rejected upload can leave unread request bytes and cause a TCP reset
    // after the response. Read the entire declared body without waiting for EOF.
    fn read_response(stream: impl Read) -> std::io::Result<Response> {
        let mut stream = BufReader::new(stream);
        let mut headers = String::new();
        while !headers.ends_with("\r\n\r\n") {
            if stream.read_line(&mut headers)? == 0 {
                return Err(std::io::ErrorKind::UnexpectedEof.into());
            }
        }
        let length = headers
            .lines()
            .filter_map(|line| line.split_once(':'))
            .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
            .expect("HTTP test responses must declare their length")
            .1
            .trim()
            .parse::<usize>()
            .unwrap();
        let mut body = vec![0; length];
        stream.read_exact(&mut body)?;
        let status = headers.split_whitespace().nth(1).unwrap().parse().unwrap();
        Ok(Response {
            status,
            headers: headers.to_ascii_lowercase(),
            body: String::from_utf8(body).unwrap(),
        })
    }

    #[test]
    fn response_reader_stops_at_content_length_and_rejects_truncation() {
        let response = b"HTTP/1.1 413 Payload Too Large\r\nContent-Length: 2\r\n\r\n{}";
        struct Reset;
        impl Read for Reset {
            fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
                Err(std::io::ErrorKind::ConnectionReset.into())
            }
        }
        let stream = (&response[..]).chain(Reset);
        assert_eq!(read_response(stream).unwrap().body, "{}");
        assert!(read_response(&response[..response.len() - 1]).is_err());
    }

    #[test]
    fn initialization_and_stateless_calls_use_the_current_request_identity() {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let recorded = Arc::clone(&calls);
        let server = McpServer::start(move |token| {
            let node = match token {
                "author-token" => "author",
                "reader-token" => "reader",
                _ => return None,
            };
            Some(Handler {
                node,
                calls: Arc::clone(&recorded),
            })
        })
        .unwrap();
        let initialized = request(
            &server.url,
            "author-token",
            json!({"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"test","version":"1"}}}),
        );
        assert_eq!(initialized.status, 200);
        assert!(initialized.headers.contains("connection: close"));
        let payload: Value = serde_json::from_str(&initialized.body).unwrap();
        assert_eq!(payload["result"]["protocolVersion"], "2025-11-25");
        assert_eq!(payload["result"]["capabilities"]["tools"], json!({}));
        for token in ["author-token", "reader-token", "author-token"] {
            let response = request(
                &server.url,
                token,
                json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_project_context","arguments":{"text":"原文"},"_meta":{"callId":"call-1"}}}),
            );
            assert_eq!(response.status, 200);
            assert!(response.headers.contains("connection: close"));
        }
        let expected = vec!["author", "reader", "author"];
        assert_eq!(
            calls
                .lock()
                .unwrap()
                .iter()
                .map(|call| call["node"].as_str().unwrap().to_owned())
                .collect::<Vec<_>>(),
            expected
        );
        assert_eq!(calls.lock().unwrap()[0]["meta"], json!({"callId":"call-1"}));
    }

    fn fixture() -> (McpServer, Arc<Mutex<Vec<Value>>>) {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let recorded = Arc::clone(&calls);
        let server = McpServer::start(move |token| {
            (token == "valid-token").then(|| Handler {
                node: "author",
                calls: Arc::clone(&recorded),
            })
        })
        .unwrap();
        (server, calls)
    }

    #[test]
    fn rejects_nonlocal_headers_routes_methods_and_media_types_before_invocation() {
        let (server, calls) = fixture();
        let body = json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_project_context"}}).to_string();
        let authority = server
            .url
            .strip_prefix("http://")
            .unwrap()
            .strip_suffix("/mcp")
            .unwrap();
        let bad_host = format!("Host: {authority}");
        let cases = [
            (
                "POST",
                "/mcp",
                "",
                Some((bad_host.as_str(), "Host: localhost:1")),
                403,
            ),
            ("POST", "/mcp", "Origin: https://example.com\r\n", None, 403),
            ("POST", "/other", "", None, 404),
            ("POST", "/mcp?query=1", "", None, 404),
            ("GET", "/mcp", "", None, 405),
            (
                "POST",
                "/mcp",
                "",
                Some(("Content-Type: application/json", "Content-Type: text/plain")),
                415,
            ),
        ];
        for (method, path, extra, replacement, expected) in cases {
            let reply = wire_request(
                &server.url,
                method,
                path,
                "valid-token",
                extra,
                &body,
                replacement,
            );
            assert_eq!(
                reply.status, expected,
                "{method} {path} {extra} {}",
                reply.body
            );
            assert!(reply.headers.contains("connection: close"));
            assert!(reply.headers.contains("cache-control: no-store"));
        }
        assert!(calls.lock().unwrap().is_empty());
    }

    #[test]
    fn bearer_scheme_is_case_insensitive_and_malformed_tokens_are_rejected() {
        let (server, calls) = fixture();
        let body = json!({"jsonrpc":"2.0","id":1,"method":"tools/list"}).to_string();
        let accepted = wire_request(
            &server.url,
            "POST",
            "/mcp",
            "valid-token",
            "",
            &body,
            Some(("Bearer valid-token", "bEaReR valid-token")),
        );
        assert_eq!(accepted.status, 200);
        for invalid in ["unknown", "", "valid-token extra", " valid-token"] {
            assert_eq!(
                wire_request(&server.url, "POST", "/mcp", invalid, "", &body, None).status,
                401
            );
        }
        assert!(calls.lock().unwrap().is_empty());
    }

    #[test]
    fn bounds_both_declared_and_streamed_bodies_at_one_mebibyte() {
        let (server, calls) = fixture();
        let body = json!({"jsonrpc":"2.0","id":1,"method":"tools/list"}).to_string();
        let declared = format!("Content-Length: {}", body.len());
        let too_large = "Content-Length: 1048577";
        assert_eq!(
            wire_request(
                &server.url,
                "POST",
                "/mcp",
                "valid-token",
                "",
                &body,
                Some((&declared, too_large))
            )
            .status,
            413
        );

        let mut boundary = body;
        boundary.push_str(&" ".repeat(1024 * 1024 - boundary.len()));
        assert_eq!(
            wire_request(
                &server.url,
                "POST",
                "/mcp",
                "valid-token",
                "",
                &boundary,
                None
            )
            .status,
            200
        );

        let authority = server
            .url
            .strip_prefix("http://")
            .unwrap()
            .strip_suffix("/mcp")
            .unwrap();
        let mut socket = TcpStream::connect(authority).unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        write!(socket,"POST /mcp HTTP/1.1\r\nHost: {authority}\r\nAuthorization: Bearer valid-token\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n").unwrap();
        boundary.push(' ');
        socket
            .write_all(format!("{:x}\r\n{boundary}\r\n0\r\n\r\n", boundary.len()).as_bytes())
            .unwrap();
        assert_eq!(read_response(socket).unwrap().status, 413);
        assert!(calls.lock().unwrap().is_empty());
    }

    #[test]
    fn notifications_and_client_responses_are_acknowledged_without_dispatch() {
        let (server, calls) = fixture();
        for message in [
            json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
            json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":9}}),
            json!({"jsonrpc":"2.0","method":"tools/call","params":{"name":"get_project_context"}}),
            json!({"jsonrpc":"2.0","id":4,"result":{}}),
            json!({"jsonrpc":"2.0","id":5,"error":{"code":-32000,"message":"cancelled"}}),
            json!([]),
        ] {
            let reply = request(&server.url, "valid-token", message);
            assert_eq!(reply.status, 202, "{}", reply.body);
            assert!(reply.body.is_empty());
        }
        assert!(calls.lock().unwrap().is_empty());
    }

    #[test]
    fn rejects_invalid_json_rpc_envelopes_before_dispatch() {
        let (server, calls) = fixture();
        for message in [
            Value::Null,
            json!("hello"),
            json!({"jsonrpc":"1.0","id":1,"method":"tools/list"}),
            json!({"jsonrpc":"2.0","id":1}),
            json!({"jsonrpc":"2.0","id":null,"method":"tools/list"}),
            json!({"jsonrpc":"2.0","id":1.5,"method":"tools/list"}),
            json!({"jsonrpc":"2.0","id":1,"method":"tools/list","params":[]}),
            json!({"jsonrpc":"2.0","id":1,"method":"tools/list","extra":1}),
            json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_project_context","_meta":null}}),
            json!({"jsonrpc":"2.0","id":1,"result":null}),
            json!({"jsonrpc":"2.0","id":1,"error":{"code":"bad","message":"invalid"}}),
        ] {
            let reply = request(&server.url, "valid-token", message);
            assert_eq!(reply.status, 400, "{}", reply.body);
            assert_eq!(
                serde_json::from_str::<Value>(&reply.body).unwrap()["error"]["code"],
                -32700
            );
        }
        assert_eq!(
            wire_request(
                &server.url,
                "POST",
                "/mcp",
                "valid-token",
                "",
                "{invalid",
                None
            )
            .status,
            400
        );
        assert!(calls.lock().unwrap().is_empty());
    }

    #[test]
    fn negotiates_versions_and_requires_the_streamable_http_accept_header() {
        let (server, _) = fixture();
        let body = json!({"jsonrpc":"2.0","id":1,"method":"ping"}).to_string();
        let unsupported = wire_request(
            &server.url,
            "POST",
            "/mcp",
            "valid-token",
            "Mcp-Protocol-Version: 2099-01-01\r\n",
            &body,
            None,
        );
        assert_eq!(unsupported.status, 400);
        let unaccepted = wire_request(
            &server.url,
            "POST",
            "/mcp",
            "valid-token",
            "",
            &body,
            Some(("application/json, text/event-stream", "application/json")),
        );
        assert_eq!(unaccepted.status, 406);
        for (requested, expected) in [("2024-11-05", "2024-11-05"), ("2099-01-01", "2025-11-25")] {
            let reply = request(
                &server.url,
                "valid-token",
                json!({"jsonrpc":"2.0","id":"init","method":"initialize","params":{"protocolVersion":requested,"capabilities":{},"clientInfo":{"name":"test","version":"1"}}}),
            );
            assert_eq!(reply.status, 200);
            assert_eq!(
                serde_json::from_str::<Value>(&reply.body).unwrap()["result"]["protocolVersion"],
                expected
            );
        }
        let ping = request(
            &server.url,
            "valid-token",
            json!({"jsonrpc":"2.0","id":1,"method":"ping"}),
        );
        assert_eq!(
            serde_json::from_str::<Value>(&ping.body).unwrap()["result"],
            json!({})
        );
    }

    #[test]
    fn uses_the_visible_catalog_and_preserves_arguments_metadata_and_results() {
        let (server, calls) = fixture();
        let listed = request(
            &server.url,
            "valid-token",
            json!({"jsonrpc":"2.0","id":"catalog","method":"tools/list"}),
        );
        let catalog: Value = serde_json::from_str(&listed.body).unwrap();
        assert_eq!(catalog["result"]["tools"][0]["name"], "get_project_context");
        let hidden = request(
            &server.url,
            "valid-token",
            json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"submit_result"}}),
        );
        assert_eq!(
            serde_json::from_str::<Value>(&hidden.body).unwrap()["error"]["code"],
            -32602
        );
        assert!(calls.lock().unwrap().is_empty());
        let meta =
            json!({"mixcat":{"turnToken":"turn-1","opaque":"{\"raw\":true}"},"progressToken":42});
        let reply = request(
            &server.url,
            "valid-token",
            json!({"jsonrpc":"2.0","id":"call","method":"tools/call","params":{"name":"get_project_context","arguments":{"nested":[null,false,"原文",{"decimal":1.25}]},"_meta":meta}}),
        );
        let value: Value = serde_json::from_str(&reply.body).unwrap();
        assert_eq!(value["id"], "call");
        assert_eq!(
            value["result"]["structuredContent"]["echo"],
            calls.lock().unwrap()[0]["arguments"]
        );
        assert_eq!(calls.lock().unwrap()[0]["meta"], meta);
        request(
            &server.url,
            "valid-token",
            json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_project_context"}}),
        );
        assert_eq!(calls.lock().unwrap()[1]["arguments"], json!({}));
        assert_eq!(calls.lock().unwrap()[1]["meta"], json!({}));
    }

    #[test]
    fn invalid_tool_params_never_reach_the_handler() {
        let (server, calls) = fixture();
        for params in [
            json!({}),
            json!({"name":7}),
            json!({"name":"get_project_context","arguments":[]}),
            json!({"name":"get_project_context","arguments":null}),
            json!({"name":"get_project_context","task":null}),
            json!({"name":"get_project_context","task":{"ttl":"long"}}),
        ] {
            let reply = request(
                &server.url,
                "valid-token",
                json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":params}),
            );
            assert_eq!(
                serde_json::from_str::<Value>(&reply.body).unwrap()["error"]["code"],
                -32602,
                "{}",
                reply.body
            );
        }
        assert!(calls.lock().unwrap().is_empty());
    }

    #[test]
    fn accepts_bounded_batches_and_does_not_dispatch_invalid_batches() {
        let (server, calls) = fixture();
        let reply = request(
            &server.url,
            "valid-token",
            json!([
                {"jsonrpc":"2.0","method":"notifications/initialized"},
                {"jsonrpc":"2.0","id":"ping","method":"ping"},
                {"jsonrpc":"2.0","id":"call","method":"tools/call","params":{"name":"get_project_context"}}
            ]),
        );
        let results: Value = serde_json::from_str(&reply.body).unwrap();
        assert_eq!(results.as_array().unwrap().len(), 2);
        assert_eq!(results[0]["id"], "ping");
        assert_eq!(results[1]["id"], "call");
        assert_eq!(calls.lock().unwrap().len(), 1);
        let mut oversized = vec![json!({"jsonrpc":"2.0","id":1,"method":"ping"}); 101];
        assert_eq!(
            request(&server.url, "valid-token", Value::Array(oversized.clone())).status,
            400
        );
        oversized.pop();
        assert_eq!(
            request(&server.url, "valid-token", Value::Array(oversized)).status,
            200
        );
        let invalid = request(
            &server.url,
            "valid-token",
            json!([
                {"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_project_context"}},null
            ]),
        );
        assert_eq!(invalid.status, 400);
        assert_eq!(calls.lock().unwrap().len(), 1);
        let mixed_init = request(
            &server.url,
            "valid-token",
            json!([
                {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"test","version":"1"}}},
                {"jsonrpc":"2.0","id":2,"method":"ping"}
            ]),
        );
        assert_eq!(mixed_init.status, 400);
    }
}
