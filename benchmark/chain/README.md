# chain_bench: does any tool return the ordered chain around a handler?

4 apps, 5 handlers each, 10 points per tool per app. Same method and scoring shape every time: rule and ground truth written before any run, ground truth confirmed by running the real app and logging execution order, then a separate source check by a second reviewer. Tools: built-in CLI/MCP commands only, no LLM, at most 3 commands per handler, telemetry off.

Re-run 2026-12-04 with current Neorion master and the latest version of every tool, rules unchanged. All 4 apps re-run for competitors this time, Spring included.

| App (commit) | Framework | Neorion 0.6.0 (bcdd734) | GitNexus 1.6.12 | Graphify 0.9.126 | CodeGraph 1.6.7 | codebase-memory-mcp 0.12.1 |
|---|---|---|---|---|---|---|
| NestJS RealWorld (c1c2cc4) | NestJS 7 (TS) | **10** | 0 (1 lenient) | 0 | 0 | 0 |
| Gin RealWorld (de2be2a) | Go Gin 1.10 | **10** | 0 | 0 | 0 | 0 |
| FastAPI RealWorld (029eb77) | FastAPI 0.79 (Python) | **10** | 0 (1 lenient) | 0 | 0 | 0 |
| Spring Boot RealWorld (ee17e31) | Spring Boot 2.6 / Security 5.6 (Java) | not supported | 0 | 0 | 0 | 0 |
| **Total /30, 3 apps every tool ran on (= the 3 Neorion supports)** | | **30** | **0 (2 lenient)** | **0** | **0** | **0** |
| Total /40, all 4 apps (competitors only) | | n/a | 0 (2 lenient) | 0 | 0 | 0 |

Changes vs 2026-12-02: no score moved. Only Graphify had a new release (0.9.124 → 0.9.126); its output is identical on NestJS/Gin/FastAPI and on Spring has +22 edges but the same handler/filter edges. GitNexus, CodeGraph and codebase-memory-mcp (same versions) gave identical output after sorting. Neorion f455224 → bcdd734 gave the same numbered layers on all 15 handlers; its headers are more conservative (NestJS: `# partial: semantics not verified for @nestjs/core 7`; FastAPI: route prefix printed as `/<?>` with `# partial: prefix unresolved`, where 12-02 printed `/api` from the settings default). The prefix is not scored.

Earlier runs: 2026-12-02 (Neorion 0.6.0 f455224, GitNexus 1.6.12, Graphify 0.9.124, CodeGraph 1.6.7, cbm 0.12.1; Spring not re-run) scored the same 30 / 0 (2 lenient) / 0 / 0 / 0; 2026-11-30 to 12-01 (no Neorion, Graphify 0.9.123, CodeGraph 1.6.6) scored 0 (2 lenient) / 0 / 0 / 0 out of 40.

Neorion: one `query wrappers '<METHOD> <path>'` per handler, numbered layers outermost first with source lines (e.g. Gin H5: Logger > Recovery > AuthMiddleware(false) @hello.go:43 > AuthMiddleware(true) @hello.go:48 > UserRetrieve). On FastAPI it also lists loader/repository/settings dependencies that are not scored; they are real layers, so they were ignored rather than counted as wrong.

No competitor claims an order in any app; Neorion gives an explicit order on all 15 scored handlers. The 2 lenient GitNexus points are routes where nothing app-level gates the handler and GitNexus prints `middleware: []` for every route anyway.

What decides the chain in each app (none of it is a call to or from the handler):
- NestJS: `consumer.apply(AuthMiddleware).forRoutes({path, method})` tables + `@UsePipes`.
- Gin: statement order in hello.go. `v1.Group()` copies the middleware list at creation, so later `v1.Use(AuthMiddleware(...))` reaches only groups made after it; two auth layers on some routes.
- FastAPI: nested `Depends()` (auth 2 levels down) + route-level `dependencies=[...]` solved before handler params.
- Spring: ordered `antMatchers` rules in one security config (first match wins, `GET /articles/feed` before `GET /articles/**`) + `addFilterBefore(JwtTokenFilter)`.

Neorion does not support Spring/Java. Per-app pre-registrations, runtime checks, per-handler score tables and raw tool output are kept with the benchmark workspace (not in this repo).
