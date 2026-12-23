---
layout: post
title: "Adding an MCP Server to a Rails App: Tools, Tokens, and the Stateless Spec"
author: Hamza Gedikkaya
categories:
  - AI
  - Rails
description: "Add an MCP server to a Rails 8.1 app with the official Ruby SDK: tool design, token auth, per-user authorization, the stateless 2026-07-28 spec, and tests."
cover:
  motif: orbit
  palette: violet
  label: "Rails <em>×</em> MCP"
tags:
  - Ruby on Rails
  - AI
  - MCP
  - API Design
  - Security
---

Sooner or later someone asks whether the AI assistant they already use can "just look it up in our app". The honest options used to be bad ones: paste data into a chat window, hand the model a database connection, or let it click through the UI. The [Model Context Protocol](https://modelcontextprotocol.io) is the fourth option: your app publishes a small set of tools, the assistant calls them, and every call goes through your code and your authorization rules.

This post adds an MCP server to a Rails 8.1 app with the official Ruby SDK. It covers the parts a "hello world" skips: how to shape tools, how to authenticate and scope every call to a user, what the stateless 2026 revision of the spec changes for deployment, and how to test the whole thing. Everything here ran on Ruby 4.0.10, Rails 8.1.4.1, PostgreSQL 17 and `mcp` 1.14.0, and I'll say where I measured and what I left out.

---

## Table of Contents

1. [What You Are Actually Building](#1-what-you-are-actually-building)
2. [Where Ruby Support Stands](#2-where-ruby-support-stands)
3. [The Example App](#3-the-example-app)
4. [Tools Are Not REST Endpoints](#4-tools-are-not-rest-endpoints)
5. [One Server per Request](#5-one-server-per-request)
6. [Authentication: a Token Verifier](#6-authentication-a-token-verifier)
7. [Authorization Lives in the Query](#7-authorization-lives-in-the-query)
8. [What the Stateless Revision Changes](#8-what-the-stateless-revision-changes)
9. [Errors, Logs and the Host Check](#9-errors-logs-and-the-host-check)
10. [Testing It Like Any Other Endpoint](#10-testing-it-like-any-other-endpoint)
11. [What I Left Out](#11-what-i-left-out)

---

## 1. What You Are Actually Building

An MCP server is a JSON-RPC endpoint. A client (the "host": Claude, an IDE, an agent framework) asks it which tools exist, shows those tool descriptions to a model, and sends a `tools/call` request when the model decides to use one. Over HTTP that is a `POST` to a single URL.

So for a Rails app the work is familiar: one route, one controller action, some plain Ruby classes, and a bearer token. What is new is the caller. A REST client is a program someone wrote against your documentation. An MCP client is a model that reads your tool descriptions at runtime, picks arguments on its own, and reads whatever you return. Most of the design decisions below follow from that.

---

## 2. Where Ruby Support Stands

This used to be a Python and TypeScript story. It isn't any more:

- The official Ruby SDK is the [`mcp` gem](https://github.com/modelcontextprotocol/ruby-sdk). It began at Shopify and reached **1.0 on July 27, 2026**, which is when its public API became stable.
- It was later [confirmed as a Tier 1 SDK](https://blog.modelcontextprotocol.io/posts/ruby-sdk-tier-1/), the highest level in MCP's SDK tiering.
- From 1.2.0 it supports the **2026-07-28** revision of the spec, the one that removes sessions. I'm using 1.14.0, released on December 15, 2026.

The gem has one runtime dependency (`json_schemer`) and ships a Rack-compatible HTTP transport, so it drops into Rails without an adapter.

---

## 3. The Example App

A small help desk, API-only. Agents are `User`s; each `Ticket` is assigned to one agent; agents add internal `Note`s. The rule that matters for the rest of the post:

> **An agent can only see and touch the tickets assigned to them.**

```ruby
# app/models/user.rb
class User < ApplicationRecord
  has_many :api_tokens, dependent: :destroy
  has_many :tickets, foreign_key: :assignee_id, inverse_of: :assignee, dependent: :restrict_with_exception
end
```

The seed data is two agents with 120 tickets each.

---

## 4. Tools Are Not REST Endpoints

The tempting first version mirrors the REST API: `list_tickets`, `show_ticket`, `create_note`, `update_note`, `list_users`... Every tool you publish is text the model has to read on every conversation and a decision it can get wrong. I ended up with three, shaped around what an agent would ask for: find tickets, read one, add a note.

All tools share a small base class:

```ruby
# app/tools/application_tool.rb
class ApplicationTool < MCP::Tool
  class << self
    private

    def current_user(server_context)
      User.find(server_context.auth_info.subject)
    end

    # Text for the model, the same data as structured content for the host.
    def ok(text, data)
      MCP::Tool::Response.new([{ type: "text", text: }], structured_content: data)
    end

    # A tool error is a normal result with isError set: the model reads it and can react.
    def failure(message)
      MCP::Tool::Response.new([{ type: "text", text: message }], error: true)
    end
  end
end
```

And the search tool, minus its `output_schema` (a JSON Schema for the `structured_content` below, omitted here for length):

```ruby
# app/tools/search_tickets_tool.rb
class SearchTicketsTool < ApplicationTool
  MAX_LIMIT = 25

  tool_name "search_tickets"
  description <<~TEXT
    Search the help-desk tickets assigned to the authenticated agent, most recently
    updated first. Returns id, subject, status and requester for at most `limit`
    tickets, plus the total number of matches. Call get_ticket for the full text
    and notes of one ticket.
  TEXT

  input_schema(
    properties: {
      query: { type: "string", description: "Words to look for in the subject or body. Omit to list everything." },
      status: { type: "string", enum: Ticket::STATUSES },
      limit: { type: "integer", minimum: 1, maximum: MAX_LIMIT, description: "Defaults to 10." }
    }
  )

  annotations(read_only_hint: true, destructive_hint: false, idempotent_hint: true, open_world_hint: false)

  def self.call(server_context:, query: nil, status: nil, limit: 10)
    scope = current_user(server_context).tickets
    scope = scope.search(query) if query.present?
    scope = scope.where(status:) if status

    total = scope.count
    tickets = scope.order(updated_at: :desc).limit(limit).map do |ticket|
      ticket.slice(:id, :subject, :status, :requester_email).merge(updated_at: ticket.updated_at.iso8601)
    end

    lines = tickets.map { |t| "##{t[:id]} [#{t[:status]}] #{t[:subject]} (#{t[:requester_email]})" }
    lines << "Showing #{tickets.size} of #{total}. Narrow the query or filter by status to see the rest." if total > tickets.size

    ok(lines.empty? ? "No tickets match." : lines.join("\n"), { total:, tickets: })
  end
end
```

Four things in there are deliberate.

**The description is the documentation, and it is read at runtime.** It says what the tool returns, what it doesn't, and which tool to call next. Nobody will read a README before calling this.

**The schema is enforced before `call` runs.** The SDK validates arguments against `input_schema` by default, and a violation comes back as a tool error the model can read and correct:

```text
limit: 500                   -> Invalid arguments: number at `/limit` is greater than: 25
status: "closed"             -> Invalid arguments: value at `/status` is not one of: ["open", "pending", "solved"]
id: "1; DROP TABLE tickets"  -> Invalid arguments: value at `/id` is not an integer
```

**Results are capped, and the cap is announced.** A model's context is a budget. Returning 120 tickets because someone asked for "my tickets" spends it on nothing. The tool returns at most 25 one-line summaries and says "Showing 2 of 41" so the model knows there is more and how to get it.

**Annotations describe the blast radius.** `read_only_hint: true` tells the host this call changes nothing. They are hints, not enforcement, but a host can use them to decide which calls need a confirmation.

---

## 5. One Server per Request

The SDK documents two ways to host a server in Rails: mount one transport built at boot, or build a server inside a controller action for every request. I use the second:

```ruby
# app/controllers/mcp_controller.rb
class McpController < ActionController::API
  TOOLS = [SearchTicketsTool, GetTicketTool, AddNoteTool].freeze
  VERIFIER = ApiTokenVerifier.new

  def create
    server = MCP::Server.new(
      name: "helpdesk",
      version: "1.0.0",
      instructions: "Help-desk tickets of the authenticated agent. Read with search_tickets and get_ticket; add_note writes.",
      tools: TOOLS
    )
    transport = MCP::Server::Transports::StreamableHTTPTransport.new(
      server,
      stateless: true,
      serve_subscriptions_listen: false,
      token_verifier: VERIFIER,
      required_scopes: ["tickets:read"],
      allowed_hosts: Rails.application.config.x.mcp_allowed_hosts
    )

    status, headers, body = transport.handle_request(request)
    response.headers.merge!(headers)
    render(json: body.first, status:)
  end
end
```

```ruby
# config/routes.rb
post "/mcp", to: "mcp#create"
match "/mcp", to: ->(_env) { [405, { "allow" => "POST" }, []] }, via: %i[get delete]
```

Building objects on every request sounds wasteful, so I measured it: constructing the server and the transport takes about **22 microseconds**. A whole `tools/call` round trip against local Puma, in development mode, had a median of 4.3 ms. The construction cost is noise, and in exchange nothing about a request lives in process memory, which matters in §8.

**One thing to copy carefully.** The controller example in the SDK's guide ends with `render(json: body.first, status: status, headers: headers)`. In my app Rails silently ignored the `headers:` key, so every `401` went out without a `WWW-Authenticate` header, which is the header an OAuth-capable client reads to find out how to authenticate. Merging the transport's headers into `response.headers` yourself, as above, fixes it; one of the tests in §10 exists to keep it fixed.

---

## 6. Authentication: a Token Verifier

The transport takes any object that responds to `verify(token)`. Mine looks up a personal access token:

```ruby
# app/models/api_token.rb
class ApiToken < ApplicationRecord
  belongs_to :user

  scope :active, -> { where("expires_at IS NULL OR expires_at > ?", Time.current) }

  # The plaintext token is shown once, at creation. Only its SHA-256 is stored.
  def self.issue!(user:, name:, scopes:, expires_at: 90.days.from_now)
    plaintext = "hd_#{SecureRandom.urlsafe_base64(32)}"
    create!(user:, name:, scopes:, expires_at:, token_digest: digest(plaintext))
    plaintext
  end

  def self.digest(plaintext) = OpenSSL::Digest::SHA256.hexdigest(plaintext)
end
```

```ruby
# app/mcp/api_token_verifier.rb
class ApiTokenVerifier
  def verify(plaintext)
    token = ApiToken.active.find_by(token_digest: ApiToken.digest(plaintext))
    raise MCP::Server::OAuth::InvalidTokenError, "Unknown or expired token" unless token

    token.update_column(:last_used_at, Time.current) if token.last_used_at.nil? || token.last_used_at < 1.minute.ago

    MCP::Server::OAuth::AccessToken.new(
      token: plaintext,
      subject: token.user_id.to_s,
      scopes: token.scopes,
      expires_at: token.expires_at&.to_i
    )
  end
end
```

The verifier runs before the request body is read, and the transport turns each failure into the response RFC 6750 asks for. These are the real headers from the running app:

| Request | Status | `WWW-Authenticate` |
|---|---|---|
| No token | 401 | `Bearer scope="tickets:read"` |
| Unknown or expired token | 401 | `Bearer error="invalid_token", error_description="Unknown or expired token", scope="tickets:read"` |
| Valid token without `tickets:read` | 403 | `Bearer error="insufficient_scope", error_description="Token is missing required scopes: tickets:read", scope="tickets:read"` |

Authentication happens on every HTTP request and is never cached, so an expired or revoked token stops working on the next call.

A host connects with a URL and a header. In Claude Code, for example:

```console
$ claude mcp add --transport http helpdesk https://helpdesk.example.com/mcp \
    --header "Authorization: Bearer hd_..."
```

Personal access tokens are the right size for a first-party integration where each person creates their own token. The MCP spec's full answer is OAuth 2.1, with your endpoint acting as a resource server and a separate authorization server issuing tokens; the SDK ships `JWTVerifier` and `IntrospectionVerifier` for that, and they plug into the same `token_verifier:` slot. I haven't built that flow here.

---

## 7. Authorization Lives in the Query

The model is not a security boundary. It will call `get_ticket` with whatever id appears in the conversation, including one it was never given. So no tool starts from `Ticket.find`. Every one starts from the user:

```ruby
# app/tools/get_ticket_tool.rb
def self.call(id:, server_context:)
  ticket = current_user(server_context).tickets.find_by(id:)
  # Same answer for "does not exist" and "not yours": the tool must not confirm other people's ticket ids.
  return failure("Ticket #{id} not found.") unless ticket
  # ...
end
```

With two agents, Ada and Grace, and ticket 1 belonging to Ada:

```text
ada reads own ticket 1:        isError=false  "#1 [open] Two-factor code never arrives"
grace reads ada's ticket 1:    isError=true   "Ticket 1 not found."
ticket that does not exist:    isError=true   "Ticket 999999 not found."
grace notes on ada's ticket:   isError=true   "Ticket 1 not found."
```

The write tool needs a second scope, and here there is a choice. The SDK offers `server_context.require_scopes!("tickets:write")`, which answers with a JSON-RPC protocol error:

```json
{"jsonrpc":"2.0","id":7,"error":{"code":-32600,"message":"Invalid Request","data":"Token is missing required scopes: tickets:write"}}
```

That is correct, but a protocol error is addressed to the client software. I'd rather tell the model something it can pass on to the person, so the tool checks the scope and returns a tool error:

```ruby
# app/tools/add_note_tool.rb
def self.call(ticket_id:, body:, server_context:)
  unless server_context.auth_info.scope?("tickets:write")
    return failure("This token is read-only. Adding notes needs a token with the tickets:write scope.")
  end

  user = current_user(server_context)
  ticket = user.tickets.find_by(id: ticket_id)
  return failure("Ticket #{ticket_id} not found.") unless ticket

  note = ticket.notes.create!(user:, body:)
  ok("Note #{note.id} added to ticket #{ticket.id}.", { note_id: note.id, ticket_id: ticket.id })
end
```

The rule I follow: **protocol errors for the client, tool errors for the model.** Anything the model could fix or explain is a tool error.

---

## 8. What the Stateless Revision Changes

Until this year an MCP connection began with a handshake: the client sent `initialize`, the server answered with a session id, and every later request had to carry it. The server had to remember that session somewhere.

The 2026-07-28 revision removes the handshake and the session. Each request names its protocol version and describes its client by itself. This is a complete exchange with my app, with no request before it:

```console
$ curl -s http://127.0.0.1:3900/mcp \
    -H "Authorization: Bearer $TOKEN" \
    -H "Accept: application/json, text/event-stream" \
    -H "MCP-Protocol-Version: 2026-07-28" \
    -H "Mcp-Method: tools/call" \
    -H "Mcp-Name: search_tickets" \
    --json '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{
      "name":"search_tickets","arguments":{"status":"open","limit":2},
      "_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28",
               "io.modelcontextprotocol/clientInfo":{"name":"curl","version":"1.0"},
               "io.modelcontextprotocol/clientCapabilities":{}}}}'
```

```json
{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"#22 [open] Cannot reset password (customer29@example.org)\n#2 [open] Refund for duplicate charge (customer39@example.org)\nShowing 2 of 41. Narrow the query or filter by status to see the rest."}],"isError":false,"structuredContent":{"total":41,"tickets":[...]},"resultType":"complete"}}
```

The method and tool name are repeated in headers so a proxy can route or rate-limit without parsing the body; leave one out and the SDK answers `Header mismatch: Mcp-Method header is required on the modern path`.

Why this matters to a Rails app is easiest to show. I ran Puma with two workers and put two endpoints in the same app: the per-request controller from §5, and a transport mounted at boot with its default in-memory sessions. A script connected and made 20 tool calls, ten times over, for each endpoint and each lifecycle:

| Endpoint | Client lifecycle | Successful calls |
|---|---|---:|
| Per-request controller, `stateless: true` | Handshake (2025-11-25) | 200 of 200 |
| Per-request controller, `stateless: true` | Stateless (2026-07-28) | 200 of 200 |
| Mounted at boot, in-memory sessions | Handshake (2025-11-25) | **60 of 200** |
| Mounted at boot, in-memory sessions | Stateless (2026-07-28) | 200 of 200 |

The failing row is the classic one: the worker that answered `initialize` holds the session, the next request lands on the other worker, and the client gets "session not found". One of the ten runs happened to stay on a single worker and passed completely, which is exactly how this reaches production unnoticed. One run could not finish the handshake at all.

Two practical conclusions. First, if you host the server in a controller with `stateless: true`, older clients work across processes too. Second, a client on the new revision never has the problem, whichever way you host. The SDK's client picks the new lifecycle automatically when the server offers it, and falls back to the handshake when it doesn't.

---

## 9. Errors, Logs and the Host Check

**Exceptions stay inside.** To see what a client gets when a tool raises, I added a throwaway tool named `boom` whose body is `Ticket.find(-1)`. The answer is a generic JSON-RPC error and nothing else:

```json
{"jsonrpc":"2.0","id":8,"error":{"code":-32603,"message":"Internal error","data":"Internal error calling tool boom"}}
```

No class name, no message, no backtrace. That is the right default, and it means you must send the exception somewhere yourself:

```ruby
# config/initializers/mcp.rb
# The transport only answers requests whose Host header is loopback unless told otherwise.
Rails.application.config.x.mcp_allowed_hosts = ENV.fetch("MCP_ALLOWED_HOSTS", "").split(",")

MCP.configure do |config|
  # Exceptions raised inside a tool never reach the client; send them where the rest of the app's errors go.
  config.exception_reporter = ->(exception, _context) { Rails.error.report(exception, handled: true, source: "mcp") }
  # One ActiveSupport::Notifications event per JSON-RPC request.
  config.around_request = ->(data, &request) { ActiveSupport::Notifications.instrument("request.mcp", data, &request) }
end

ActiveSupport::Notifications.subscribe("request.mcp") do |event|
  payload = event.payload
  Rails.logger.info(
    "[mcp] #{payload[:method]} #{payload[:tool_name]} #{event.duration.round(1)}ms#{" error=#{payload[:error]}" if payload[:error]}"
  )
end
```

```text
[mcp] tools/call search_tickets 1.7ms
[mcp] tools/call get_ticket 0.9ms
[mcp] tools/call search_tickets 0.1ms error=invalid_schema
[mcp] tools/call get_ticket 0.0ms error=missing_required_arguments
[mcp] tools/call boom 2.5ms error=internal_error
```

The payload also carries `tool_arguments`. I log the tool name and leave the arguments out, because they are whatever the user was talking about.

**The Host check will surprise you once.** The transport validates the `Host` header as a defence against DNS rebinding, and by default it only accepts loopback names. It worked on my machine and would have returned `403` on any real domain. `allowed_hosts:` takes the names you serve from; I feed it from an environment variable so it is part of deploy configuration and not a code change.

---

## 10. Testing It Like Any Other Endpoint

Because each request stands alone, an integration test is one `post`. No handshake, no session to set up:

```ruby
# test/integration/mcp_test.rb
class McpTest < ActionDispatch::IntegrationTest
  setup do
    # The transport refuses any Host that is not loopback or explicitly allowed,
    # and integration tests default to www.example.com.
    host! "localhost"

    @ada   = User.create!(name: "Ada", email: "ada@example.com")
    @grace = User.create!(name: "Grace", email: "grace@example.com")
    @ticket = @ada.tickets.create!(subject: "Cannot reset password", body: "Reset link expired.", requester_email: "c@example.org")
    @grace.tickets.create!(subject: "Cannot reset password", body: "Same here.", requester_email: "d@example.org")

    @read_only  = ApiToken.issue!(user: @ada, name: "ro", scopes: %w[tickets:read])
    @read_write = ApiToken.issue!(user: @ada, name: "rw", scopes: %w[tickets:read tickets:write])
  end

  test "a request without a token gets a bearer challenge" do
    rpc("tools/list", token: nil)

    assert_response :unauthorized
    assert_match(/\ABearer/, response.headers["WWW-Authenticate"])
  end

  test "search only sees the caller's tickets" do
    result = call_tool("search_tickets", { query: "password" }, token: @read_only)

    assert_equal 1, result.dig("structuredContent", "total")
    assert_equal [@ticket.id], result.dig("structuredContent", "tickets").map { |ticket| ticket["id"] }
  end

  test "a read-only token cannot add a note" do
    assert_no_difference -> { Note.count } do
      result = call_tool("add_note", { ticket_id: @ticket.id, body: "Asked for a screenshot." }, token: @read_only)
      assert result["isError"]
    end
  end

  private

  def rpc(method, params = {}, token:)
    headers = { "Accept" => "application/json, text/event-stream" }
    headers["Authorization"] = "Bearer #{token}" if token

    post "/mcp", params: { jsonrpc: "2.0", id: 1, method:, params: }, headers:, as: :json
    response.parsed_body
  end

  def call_tool(name, arguments, token:)
    rpc("tools/call", { name:, arguments: }, token:).fetch("result")
  end
end
```

The full file has eight tests: the challenge header, the Host check, the tool list, search isolation, reading someone else's ticket, both write cases, and schema validation. They run in a quarter of a second.

For a check against a running server I use the SDK's own client, which also proves both lifecycles work:

```ruby
transport = MCP::Client::HTTP.new(url: "http://127.0.0.1:3900/mcp", headers: { "Authorization" => "Bearer #{token}" })
client = MCP::Client.new(transport:)
client.connect                       # or connect(mode: :legacy)
client.protocol_version              # => "2026-07-28"
client.call_tool(name: "search_tickets", arguments: { query: "password", limit: 2 })
```

The client needs `faraday` and `event_stream_parser` in the Gemfile; the server side doesn't.

---

## 11. What I Left Out

- **OAuth.** Personal access tokens only. For clients you don't control, the spec expects OAuth 2.1 and a protected-resource metadata document. The SDK has the pieces; I haven't wired them here.
- **Prompt injection.** A ticket body is text written by a stranger, and `get_ticket` hands it to a model that can also call `add_note`. Scoping every tool to the token's user limits what a hostile ticket can make the model do, and so does issuing read-only tokens by default, but neither makes the text trustworthy. Treat every write tool as if the least trusted text in your database could trigger it.
- **Retries.** A host may repeat a call that timed out. `add_note` would then add the note twice. If that matters for a tool, accept a client-generated key and put a unique index on it.
- **Rate limiting.** The endpoint is an ordinary controller action, so whatever you already use applies, including Rails' own `rate_limit`. I didn't add any.
- **Resources and prompts.** MCP has more than tools. Tools were all this app needed.
- **How models behave.** Everything above was tested at the protocol level, with the SDK's client, `curl` and integration tests. I have no numbers on how often a particular model picks the right tool, and I'd be suspicious of anyone who offers one without a benchmark.

---

## Conclusion

An MCP server in Rails is less exotic than it sounds: one action, a few classes, a token. The decisions that take thought are the ones every API needs anyway, seen from a new angle. Publish few tools and describe them for a reader who has never seen your app. Start every query from the authenticated user. Keep nothing in process memory. Tell the model what went wrong in words it can use, and keep the details of real failures to yourself.

The stateless revision makes the deployment part easy. The design part is still yours.

## Resources

- [Model Context Protocol](https://modelcontextprotocol.io) and the [2026-07-28 changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog)
- [Official Ruby SDK](https://github.com/modelcontextprotocol/ruby-sdk) and its [guides](https://ruby.sdk.modelcontextprotocol.io), including [transports](https://ruby.sdk.modelcontextprotocol.io/server/transports/) and [authorization](https://ruby.sdk.modelcontextprotocol.io/server/authorization/)
- [The Official Ruby SDK for MCP Reaches 1.0](https://blog.modelcontextprotocol.io/posts/ruby-sdk-1-0/)
- [The Official Ruby SDK for MCP Reaches Tier 1](https://blog.modelcontextprotocol.io/posts/ruby-sdk-tier-1/)
- [RFC 6750: Bearer Token Usage](https://datatracker.ietf.org/doc/html/rfc6750)
