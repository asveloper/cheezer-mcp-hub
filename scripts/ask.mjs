import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { root } from "./root.mjs";

/*
 * Says hello to servers as an app would, and tells what they answer. Nobody signs in, and no tool is
 * run. For whoever proposes a server, and for whoever looks at the proposal.
 *
 *   node scripts/ask.mjs servers/ac/acme.json ...
 *   node scripts/ask.mjs --since <commit>           the servers that are new or changed since then
 *   ... --folder <folder>                           of another checkout
 */

const MOST = 30;
const WAIT_MS = 20_000;
const MOST_BYTES = 8_000_000;
const CLIENT = { name: "cheezer-mcp-hub-check", version: "1" };
/* Two generations of the protocol: the newer one is asked first. */
const NEWER = "2026-07-28";
const OLDER = "2025-11-25";

/* The answer with this id, from JSON or from a stream of events. */
function answerIn(text, id) {
    const parts = /^\s*[[{]/.test(text)
        ? [text]
        : text.split(/\r?\n\r?\n/).map(event => event.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5)).join("\n"));
    for (const part of parts) {
        try {
            const found = [JSON.parse(part)].flat().find(message => message?.id === id && (message.result || message.error));
            if (found) return found;
        } catch { /* Not whole yet, or no JSON. */ }
    }

    return undefined;
}

async function send(url, message, headers = {}) {
    const response = await fetch(url, {
        method: "POST", redirect: "follow", signal: AbortSignal.timeout(WAIT_MS), body: JSON.stringify({ jsonrpc: "2.0", ...message }),
        headers: { "accept": "application/json, text/event-stream", "content-type": "application/json", ...headers }
    });
    let text = "";
    const decoder = new TextDecoder();
    for await (const piece of response.body ?? []) {
        text += decoder.decode(piece, { stream: true });
        /* A stream may stay open behind the answer. */
        if (answerIn(text, message.id) || text.length > MOST_BYTES) break;
    }

    return { status: response.status, session: response.headers.get("mcp-session-id"), answer: answerIn(text, message.id) };
}

async function greet(url) {
    const _meta = {
        "io.modelcontextprotocol/protocolVersion": NEWER, "io.modelcontextprotocol/clientInfo": CLIENT, "io.modelcontextprotocol/clientCapabilities": {}
    };
    const newer = method => ({ "mcp-protocol-version": NEWER, "mcp-method": method });
    const first = await send(url, { id: 1, method: "server/discover", params: { _meta } }, newer("server/discover")).catch(() => undefined);
    if (first?.answer?.result) return { hello: first, tools: () => send(url, { id: 2, method: "tools/list", params: { _meta } }, newer("tools/list")) };
    const hello = await send(url, { id: 1, method: "initialize", params: { protocolVersion: OLDER, capabilities: {}, clientInfo: CLIENT } });
    const headers = { "mcp-protocol-version": hello.answer?.result?.protocolVersion ?? OLDER, ...hello.session ? { "mcp-session-id": hello.session } : {} };

    return {
        hello,
        async tools() {
            await send(url, { method: "notifications/initialized" }, headers).catch(() => undefined);

            return send(url, { id: 2, method: "tools/list", params: {} }, headers);
        }
    };
}

async function ask(url) {
    if (url.includes("{")) return "not asked: its address waits for what a user enters";
    try {
        const { hello, tools } = await greet(url);
        if (hello.status === 401) return "answers, and wants a sign-in";
        if (!hello.answer?.result) return hello.answer?.error ? "answers, but refuses the greeting" : `no MCP server there (HTTP ${hello.status})`;
        const listed = await tools();
        if (listed.status === 401 || listed.answer?.error) return "answers, and wants a sign-in for its tools";

        return `answers, with ${listed.answer?.result?.tools?.length ?? "an unknown number of"} tools`;
    } catch (error) {
        return `no answer (${error.name === "TimeoutError" ? `nothing for ${WAIT_MS / 1000} seconds` : error.cause?.code ?? error.message})`;
    }
}

function changedSince(commit) {
    const changed = execFileSync("git", ["diff", "--name-only", "--no-renames", "--diff-filter=AM", commit, "--", "servers"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

    return changed.split("\n").filter(path => path.endsWith(".json"));
}

const since = process.argv.indexOf("--since");
const paths = since > 0 ? changedSince(process.argv[since + 1]) : process.argv.slice(2);
if (paths.length === 0) console.log("There is no server to ask.");
const rows = [];
for (const path of paths.slice(0, MOST)) {
    let server;
    try {
        server = JSON.parse(readFileSync(join(root, path), "utf8"));
    } catch {
        console.log(`${path}: cannot be read`);
        continue;
    }
    const { url } = server;
    const said = typeof url === "string" && /^https:\/\//.test(url) ? await ask(url) : "not asked: it has no address";
    console.log(`${path}: ${said}`);
    rows.push([path, String(url ?? ""), said]);
}
if (paths.length > MOST) console.log(`Only the first ${MOST} of ${paths.length} were asked.`);
/* A table on the run's page on GitHub. What it holds of the file is a stranger's: no line break, no table and no link of its own. */
if (process.env.GITHUB_STEP_SUMMARY && rows.length > 0) {
    const cell = text => `\`${text.replace(/[`|\r\n]/g, " ").slice(0, 200)}\``;
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `| File | Address | Answer |\n| --- | --- | --- |\n${rows.map(row => `| ${row.map(cell).join(" | ")} |`).join("\n")}\n`);
}
