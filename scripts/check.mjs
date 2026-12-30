import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { own, root } from "./root.mjs";

/*
 * Checks every file of the list, as GitHub does with each change. Needs Node.js 20 and nothing else.
 *
 *   node scripts/check.mjs                                 all files
 *   node scripts/check.mjs --since <commit> [--outsider]   says what changed since then, and with
 *                                                          --outsider what a maintainer has to look at
 *                                                          closely before it is merged
 *   ... --folder <folder>                                  the files of another checkout, by the rules
 *                                                          of this one
 *
 * schema.json says what a line may hold. What several lines or files have to agree on is here. The
 * hub checks a file once more when it reads it, and leaves out one it cannot use.
 */

const schema = JSON.parse(readFileSync(join(own, "schema.json"), "utf8"));
const MAINTAINERS_SET = ["reviewed", "known", "stars", "aliases", "program", "tools"];
/* What people go by in a server we reviewed, and what decides how a program is started in their sandbox. */
const TRUSTED_IN_REVIEWED = ["name", "publisher", "website", "url"];
const TRUSTED_IN_PROGRAM = ["signIn", "fields", "includeTools", "excludeTools"];
const MOST_BYTES = 300_000;
const ICON_BYTES = 6_144;
const ICON_SIDE = 64;

const problems = [];
const report = (file, text) => void problems.push({ file, text });
/* What is not wrong, but shall not be merged at a glance. */
let toLookAt = 0;
/* GitHub shows this form beside the file. */
const say = (kind, file, text) => console.log(process.env.GITHUB_ACTIONS ? `::${kind} file=${file}::${text.replaceAll("%", "%25").replaceAll("\n", "%0A")}` : `${file}: ${text}`);
const read = path => readFileSync(join(root, path));

function filesIn(folder) {
    const entries = readdirSync(join(root, folder), { recursive: true, withFileTypes: true }).filter(entry => !entry.isDirectory())
        .map(entry => ({ path: join(entry.parentPath ?? entry.path, entry.name).slice(root.length).split(sep).join("/"), isFile: entry.isFile() }));
    for (const { path } of entries.filter(entry => !entry.isFile)) report(path, "This is no plain file.");

    return entries.filter(entry => entry.isFile).map(entry => entry.path).sort();
}

/* One value against its part of schema.json: what is wrong with it, in sentences. */
const kinds = { string: "a text", boolean: "true or false", integer: "a whole number", array: "a list", object: "an object" };
const kindOf = value => Array.isArray(value) ? "array" : value === null ? "null" : Number.isInteger(value) ? "integer" : typeof value;
/* Characters nobody sees, or that turn the text around them, can make one name look like another. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029\u2800]/gu;
/* Those a script or an emoji needs to look right. */
const NEEDED = /(?<=[^\p{ASCII}\p{Default_Ignorable_Code_Point}]\uFE0F?)[\u200C\u200D](?=[^\p{ASCII}\p{Default_Ignorable_Code_Point}])|(?<=\p{Extended_Pictographic})[\uFE0E\uFE0F]|(?<=[\d#*])\uFE0F(?=\u20E3)/gu;
const placesOf = (text, pattern) => [...text.matchAll(pattern)].map(match => match.index);
const hasUnseen = (text) => {
    const needed = new Set(placesOf(text, NEEDED));

    return placesOf(text, UNSEEN).some(at => !needed.has(at));
};
/* The Cyrillic "о" in "Nоtion" is one that everybody sees and nobody notices. */
const ALPHABETS = [/\p{Script=Latin}/u, /\p{Script=Cyrillic}/u, /\p{Script=Greek}/u];
const mixesAlphabets = text => (text.match(/\p{L}+/gu) ?? []).some(word => ALPHABETS.filter(letters => letters.test(word)).length > 1);

function wrongWith(value, rule, name) {
    const says = text => `"${name}" ${text}`;
    if (rule.type && kindOf(value) !== rule.type) return [says(`has to be ${kinds[rule.type]}.`)];
    if (rule.enum && !rule.enum.includes(value)) return [says(`has to be one of these: ${rule.enum.join(", ")}.`)];
    if (typeof value === "string") {
        const length = value.length;
        if (value.trim() !== value) return [says("has a space at its beginning or end.")];
        if (length < (rule.minLength ?? 0)) return [says("is empty.")];
        if (length > (rule.maxLength ?? Infinity)) return [says(`has ${length} characters, and at most ${rule.maxLength} fit.`)];
        if (hasUnseen(value)) return [says("has characters that cannot be seen, or a line break.")];
        if (rule.pattern && !new RegExp(rule.pattern).test(value)) return [says(rule.pattern.startsWith("^https") ? "has to be one address that starts with https://" : "does not have the right form (CONTRIBUTING.md).")];
    }
    if (typeof value === "number" && (value < (rule.minimum ?? -Infinity) || value > (rule.maximum ?? Infinity))) return [says(`has to be from ${rule.minimum}${rule.maximum === undefined ? " on" : ` to ${rule.maximum}`}.`)];
    if (Array.isArray(value)) {
        if (value.length < (rule.minItems ?? 0)) return [says("is an empty list.")];
        if (value.length > (rule.maxItems ?? Infinity)) return [says(`has ${value.length} parts, and at most ${rule.maxItems} fit.`)];
        if (rule.uniqueItems && new Set(value).size !== value.length) return [says("names something twice.")];

        return value.flatMap((one, index) => wrongWith(one, rule.items, `${name}[${index}]`));
    }
    if (rule.type !== "object") return [];
    const inside = key => name ? `${name}.${key}` : key;
    const known = rule.properties ?? {};

    return [
        ...(rule.required ?? []).filter(key => !(key in value)).map(key => `"${inside(key)}" is missing.`),
        ...Object.entries(value).flatMap(([key, one]) => {
            if (Object.hasOwn(known, key)) return wrongWith(one, known[key], inside(key));

            return rule.additionalProperties === false ? [`"${inside(key)}" is not a line a file can have. CONTRIBUTING.md names them all.`] : [];
        })
    ];
}

const namesIn = text => new Set([...text.matchAll(/\{([a-z][a-z0-9_]*)\}/g)].map(match => match[1]));
const isTwice = (value, index, all) => all.indexOf(value) !== index;

/* With one of these a user's value, or the "template" around it, would start other code than the program we tried. */
const STARTS_CODE = new RegExp(`^(?:${[
    "path", "home", "shell", "env", "bash_env", "ifs", "(?:ld|dyld)_.*", "node_(?:options|path)", "npm_config_.*",
    "python(?:path|home|startup|inspect|warnings|breakpoint|userbase)", "perl5(?:opt|lib|db)", "ruby(?:opt|lib)",
    "(?:_java|java_tool|jdk_java)_options", "git_(?:ssh|ssh_command|exec_path|config.*|external_diff|pager|editor|askpass|proxy_command)"
].join("|")})$`, "i");

function wrongFields({ fields = [], url }) {
    const wrong = fields.map(field => field.id).filter(isTwice).map(id => `Two fields have the id "${id}".`);
    for (const { id, in: place, header, template, variable } of fields) {
        const parts = Object.entries({ header, template, variable }).filter(([, part]) => part !== undefined).map(([key]) => key);
        const [needed, allowed] = { header: [["header", "template"], ["header", "template"]], url: [[], []], env: [["variable"], ["variable", "template"]] }[place];
        for (const part of needed.filter(part => !parts.includes(part))) wrong.push(`The field "${id}" needs a "${part}".`);
        for (const part of parts.filter(part => !allowed.includes(part))) wrong.push(`The field "${id}" can have no "${part}", since it goes into ${place === "url" ? "the address" : `a ${place === "env" ? "variable" : place}`}.`);
        if (variable !== undefined && STARTS_CODE.test(variable)) wrong.push(`"${variable}" is no variable for what a user enters.`);
        if (template !== undefined && template.split("{value}").length !== 2) wrong.push(`The "template" of the field "${id}" needs {value} once.`);
        if (url === undefined && place !== "env") wrong.push(`The field "${id}" of a program has to go into a variable.`);
        if (url !== undefined && place === "env") wrong.push(`The field "${id}" goes into a variable, which only programs have.`);
    }

    return wrong;
}

const PRIVATE = /\.(?:local|localhost|internal|intranet|lan|home|corp|test|example|invalid|onion|alt|arpa)$/;

function wrongAddress({ url, fields = [], tools }) {
    if (!URL.canParse(url.replace(/\{[a-z][a-z0-9_]*\}/g, "x"))) return ["\"url\" is not an address."];
    const wrong = tools ? ["Only a program can have \"tools\": the hub asks a server for them."] : [];
    const { username, password, hostname } = new URL(url.replace(/\{[a-z][a-z0-9_]*\}/g, "x"));
    if (username || password) wrong.push("\"url\" may not hold a name or a password.");
    if (!/\.[a-z][a-z0-9-]*$/.test(hostname) || PRIVATE.test(hostname)) wrong.push("\"url\" has to be an address everybody can reach.");
    if (/(?:^|\.)cheezer\.(?:ai|app)$/.test(hostname)) wrong.push("\"url\" is an address of our own.");
    const asked = new Set(fields.filter(field => field.in === "url").map(field => field.id));
    for (const name of namesIn(url)) if (!asked.has(name)) wrong.push(`"url" holds {${name}}, but no field with that id and "in": "url".`);
    for (const id of asked) if (!namesIn(url).has(id)) wrong.push(`The field "${id}" goes into the address, but "url" has no {${id}}.`);

    return wrong;
}

/* What would start something else than the program we looked at. */
const STARTS_ANOTHER = /^(?:npx|npm|pnpm|pnpx|yarn|yarnpkg|corepack|bun|bunx|deno|uv|uvx|pip[0-9.]*|pipx|poetry|sh|bash|dash|ash|zsh|ksh|fish|busybox|perl[0-9.]*|[gmn]?awk|env|xargs|find|nohup|setsid|timeout|time|nice|ionice|stdbuf|script|watch)$/i;
const isStartedItself = ({ command, args: [first = "", module = ""] }) => {
    if (!/^(?:node|python[0-9.]*)$/i.test(command)) return !STARTS_ANOTHER.test(command);

    return first === "-m" ? module !== "" && !STARTS_ANOTHER.test(module) : first !== "" && !first.startsWith("-");
};

/* Where a program comes from: one version of a package, or one commit, as it was on the day it was tried (`before`). */
const text = (pattern, maxLength = 200) => ({ type: "string", minLength: 1, maxLength, pattern });
const list = items => ({ type: "array", maxItems: 10, items });
const object = (properties, ...optional) => ({
    type: "object", additionalProperties: false, properties, required: Object.keys(properties).filter(key => !optional.includes(key))
});
const kind = name => ({ type: "string", enum: [name] });
const before = text("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?Z$");
const npmPackage = {
    package: text("^(@[a-zA-Z0-9~-][a-zA-Z0-9._~-]*/)?[a-zA-Z0-9~-][a-zA-Z0-9._~-]*$", 214),
    version: text("^\\d+\\.\\d+\\.\\d+(-[0-9A-Za-z.-]+)?(\\+[0-9A-Za-z.-]+)?$", 64)
};
const pythonName = text("^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$", 100);
const python = { type: "string", enum: ["3.11", "3.12", "3.13", "3.14"] };
const requirement = text("^[A-Za-z0-9][A-Za-z0-9._-]*(\\[[A-Za-z0-9,._-]+\\])?((==|>=|<=|~=|!=|<|>)[0-9][0-9A-Za-z.*+!]*(,(==|>=|<=|~=|!=|<|>)[0-9][0-9A-Za-z.*+!]*)*)?$", 100);
const inside = "[A-Za-z0-9_@][A-Za-z0-9_.@-]*(/[A-Za-z0-9_@][A-Za-z0-9_.@-]*)*";
const SOURCES = {
    npm: object({ kind: kind("npm"), ...npmPackage, before, with: list(object(npmPackage)) }, "with"),
    python: object({ kind: kind("python"), package: pythonName, version: text("^[0-9][0-9A-Za-z.!+_-]*$", 64), before, extras: list(pythonName), python, with: list(requirement) }, "extras", "python", "with"),
    git: object({
        kind: kind("git"), repository: text("^[A-Za-z0-9][A-Za-z0-9-]*/(?!\\.{1,2}$)[A-Za-z0-9_.-]+$"), commit: text("^[0-9a-f]{40}$"), before,
        folder: { type: "string", maxLength: 200, pattern: `^(?:${inside})?$` }, needs: { type: "object" }
    }, "folder", "needs")
};
/* What code from a repository needs beside itself. */
const NEEDS = {
    nothing: object({ kind: kind("nothing") }),
    npm: object({ kind: kind("npm") }),
    python: object({ kind: kind("python"), python, from: text(`^(?:\\.|${inside})$`), with: list(requirement) }, "python", "with")
};

function wrongSource(source) {
    const wrong = wrongWith(source, SOURCES[source.kind], "program.source");
    if (wrong.length > 0 || !source.needs) return wrong;
    const rule = NEEDS[source.needs.kind];

    return rule ? wrongWith(source.needs, rule, "program.source.needs") : [`"program.source.needs.kind" has to be one of these: ${Object.keys(NEEDS).join(", ")}.`];
}

function wrongProgram({ program, fields = [], signIn, tools = [] }) {
    const { source, env, args } = program;
    const wrong = wrongSource(source);
    if (!isStartedItself(program)) wrong.push("\"program.command\" has to start the program itself, with no package runner and no shell.");
    const texts = [...args, ...Object.values(env)];
    if (texts.some(text => typeof text !== "string" || [...namesIn(text)].some(name => name !== "home" && name !== "code"))) wrong.push("Only {home} and {code} can stand in \"program.args\" and \"program.env\".");
    if ([...Object.keys(env), ...fields.map(field => field.variable)].some(isTwice)) wrong.push("A variable is set twice.");
    const way = fields.some(field => field.secret) ? "key" : "none";
    if (signIn.length !== 1 || signIn[0] !== way) wrong.push(`"signIn" of this program has to be ["${way}"].`);
    if (tools.length === 0) wrong.push("The tools of a program have to be listed.");
    if (tools.map(tool => tool.name).some(isTwice)) wrong.push("Two tools have the same name.");

    return wrong;
}

function wrongServer(server) {
    const wrong = wrongWith(server, schema, "");
    /* The rest counts on every line having its form. */
    if (wrong.length > 0) return wrong;
    const { url, program, signIn, fields = [], website, repository, name, publisher = "" } = server;
    for (const [key, address] of Object.entries({ website, repository })) if (address !== undefined && !URL.canParse(address)) wrong.push(`"${key}" is not an address.`);
    if (mixesAlphabets(name) || mixesAlphabets(publisher)) wrong.push("A word of the name or of the publisher has letters of two alphabets.");
    if ((url === undefined) === (program === undefined)) return [url ? "A server has a \"url\" or a \"program\", not both." : "\"url\" is missing."];
    if (signIn.includes("key") && !fields.some(field => field.secret)) wrong.push("\"signIn\" has \"key\", so \"fields\" needs one with \"secret\": true.");

    return [...wrong, ...wrongFields(server), ...url === undefined ? wrongProgram(server) : wrongAddress(server)];
}

/* Two addresses that differ by a slash or by /mcp lead to one server. */
const loose = url => url.toLowerCase().replace(/(?<=\/\/[^/]+.*?)(\/(mcp|sse|v1))*\/*(?=$|\?)/, "");
const ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
/* Windows cannot have files of these names. */
const RESERVED = /^(?:con|prn|aux|nul|com\d|lpt\d)$/;

/* The id a file is for, once it is known to stand in its place. */
function idOf(path, folder, ending) {
    const name = path.split("/").at(-1);
    const id = name.slice(0, -ending.length);
    if (!name.endsWith(ending)) return void report(path, `Only ${ending} files belong into ${folder}/.`);
    if (!ID.test(id) || RESERVED.test(id)) return void report(path, "The name has to be small letters, digits and dashes, up to 63 characters.");
    const place = `${folder}/${id.slice(0, 2)}/${name}`;
    if (path !== place) return void report(path, `This file has to stand at ${place}`);

    return id;
}

/* The servers with nothing wrong in their files. `ids` gets all that have a file. */
function readServers(ids) {
    const servers = new Map();
    for (const path of filesIn("servers")) {
        const id = idOf(path, "servers", ".json");
        if (!id) continue;
        ids.add(id);
        const data = read(path);
        if (data.length > MOST_BYTES) {
            report(path, "The file is too large.");
            continue;
        }
        let server;
        try {
            server = JSON.parse(data.toString("utf8"));
        } catch (error) {
            report(path, `This is not valid JSON: ${error.message}`);
            continue;
        }
        const wrong = wrongServer(server);
        for (const text of wrong) report(path, text);
        if (wrong.length === 0) servers.set(id, { path, ...server });
    }

    return servers;
}

/* Things that only one server can have. */
function checkTwice(servers, namesOf, what) {
    const taken = new Map();
    for (const { path, ...server } of servers.values()) {
        for (const name of namesOf(server)) {
            if (taken.has(name)) report(path, `${what} stands in ${taken.get(name)} already.`);
            else taken.set(name, path);
        }
    }
}

/* Width and height as a WebP says them, for each of its three forms. */
function sizeOf(data) {
    const form = data.toString("latin1", 12, 16);
    if (form === "VP8X") return [1 + data.readUIntLE(24, 3), 1 + data.readUIntLE(27, 3)];
    if (form === "VP8 ") return [data.readUInt16LE(26) & 0x3fff, data.readUInt16LE(28) & 0x3fff];
    const bits = data.readUInt32LE(21);

    return [1 + (bits & 0x3fff), 1 + (bits >>> 14 & 0x3fff)];
}

function checkIcons(ids) {
    const paths = filesIn("icons");
    for (const path of paths) {
        const id = idOf(path, "icons", ".webp");
        if (!id) continue;
        const data = read(path);
        if (data.length < 30 || `${data.toString("latin1", 0, 4)}${data.toString("latin1", 8, 12)}` !== "RIFFWEBP") report(path, "This is no WebP picture.");
        else if (data.length > ICON_BYTES) report(path, `The picture has ${data.length} bytes, and at most ${ICON_BYTES} fit.`);
        else if (sizeOf(data).some(side => side !== ICON_SIDE)) report(path, `The picture has to be ${ICON_SIDE} by ${ICON_SIDE} pixels.`);
        if (!ids.has(id)) report(path, `There is no server for this picture: servers/${id.slice(0, 2)}/${id}.json`);
    }

    return paths.length;
}

function checkFeatured(ids) {
    const featured = JSON.parse(read("featured.json").toString("utf8"));
    for (const id of featured) if (!ids.has(id)) report("featured.json", `There is no server "${id}".`);
    if (featured.some(isTwice)) report("featured.json", "A server is named twice.");
}

/* As people read a name: "Acme AI" and "acme-ai" are one. */
const spoken = name => String(name).toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
/* The part of a host that somebody owns: roughly, which is enough for a question. */
function siteOf(address) {
    const parts = new URL(address.replace(/\{[^{}]*\}/g, "x")).hostname.split(".");

    return parts.slice(parts.length > 2 && parts.at(-1).length === 2 && parts.at(-2).length <= 3 ? -3 : -2).join(".");
}

/* What makes a new or changed server look like one we reviewed. */
function twinsOf(servers) {
    const reviewed = [...servers.values()].filter(server => server.reviewed);
    const names = new Map();
    const sites = new Map();
    for (const { path, name, publisher, url, website } of reviewed) {
        names.set(spoken(name), [...names.get(spoken(name)) ?? [], path]);
        if (!publisher) continue;
        const own = sites.get(spoken(publisher)) ?? new Set();
        for (const address of [url, website]) if (address) own.add(siteOf(address));
        sites.set(spoken(publisher), own);
    }

    return ({ path, name, publisher, url }) => {
        const alike = names.get(spoken(name))?.find(one => one !== path);
        const own = publisher && sites.get(spoken(publisher));

        return [
            ...alike ? [`${alike} has this name too, and is reviewed. If yours is from somebody else, let its name say so, such as "Acme by Jane".`] : [],
            ...own && url && !own.has(siteOf(url)) ? [`The reviewed servers of "${publisher}" stand at ${[...own].slice(0, 3).join(", ")}, and this one at ${siteOf(url)}.`] : []
        ];
    };
}

/* What a change does, for whoever looks at it. */
function checkChange(servers, since, isOutsider) {
    const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    const changes = git("diff", "--name-status", "--no-renames", since).trim().split("\n").filter(Boolean).map(line => line.split("\t"));
    for (const [kind, path] of changes.slice(0, 200)) console.log(`${{ A: "new     ", D: "removed ", M: "changed " }[kind] ?? `${kind} `} ${path}`);
    if (changes.length > 200) console.log(`and ${changes.length - 200} more files`);
    const lookClosely = (path, text) => {
        say("warning", path, isOutsider ? `${text} A maintainer will look at this closely.` : text);
        toLookAt += isOutsider ? 1 : 0;
    };
    const twins = twinsOf(servers);
    const byPath = new Map([...servers.values()].map(server => [server.path, server]));
    for (const [kind, path] of changes) {
        const [, folder] = /^(servers|icons)\//.exec(path) ?? [];
        if (!folder) lookClosely(path, "This is no server and no logo.");
        else if (kind === "D") lookClosely(path, folder === "servers" ? "This server would leave the list." : "This logo would be gone.");
        else if (folder === "icons" && kind !== "A") lookClosely(path, "This logo would be another one.");
        if (folder !== "servers" || kind === "D") continue;
        const now = byPath.get(path);
        /* One that is wrong was named already. */
        if (!now) continue;
        let before = {};
        try {
            if (kind !== "A") before = JSON.parse(git("show", `${since}:${path}`)) ?? {};
        } catch { /* It could not be read before either: all of it is new. */ }
        const isAnother = key => JSON.stringify(now[key]) !== JSON.stringify(before[key]);
        if (["name", "publisher", "url"].some(isAnother)) for (const text of twins(now)) lookClosely(path, text);
        if (!isOutsider) continue;
        for (const key of MAINTAINERS_SET.filter(isAnother)) report(path, `"${key}" is set by the maintainers. Please leave it as it was.`);
        if (before.reviewed) for (const key of TRUSTED_IN_REVIEWED.filter(isAnother)) lookClosely(path, `People go by the "${key}" of a server we reviewed.`);
        if (before.program) for (const key of TRUSTED_IN_PROGRAM.filter(isAnother)) lookClosely(path, `"${key}" decides how this program is started.`);
    }
}

const ids = new Set();
const servers = readServers(ids);
checkTwice(servers, ({ url }) => url ? [loose(url)] : [], "This address");
checkTwice(servers, ({ program }) => program ? [JSON.stringify([program.source.kind, program.source.package ?? program.source.repository, program.command, program.args]).toLowerCase()] : [], "This program");
checkTwice(servers, ({ aliases = [] }) => aliases, "One of the aliases");
const icons = checkIcons(ids);
checkFeatured(ids);
const since = process.argv.indexOf("--since");
if (since > 0) checkChange(servers, process.argv[since + 1], process.argv.includes("--outsider"));

for (const { file, text } of problems) say("error", file, text);
if (toLookAt > 0) console.log(`\nA maintainer will look closely at ${toLookAt === 1 ? "one thing" : `${toLookAt} things`} above, and until then this check stays red. You need not do anything about ${toLookAt === 1 ? "it" : "them"}.`);
if (problems.length > 0) console.log(`\n${problems.length} ${problems.length === 1 ? "problem" : "problems"}. CONTRIBUTING.md explains every line of a file.`);
if (toLookAt + problems.length > 0) process.exit(1);
console.log(`${servers.size} servers and ${icons} logos are fine.`);
