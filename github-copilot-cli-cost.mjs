#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
const program = fileURLToPath(import.meta.url);
const modes = new Set(['submitted', 'stopped', 'statusline', 'inspect', 'install', 'uninstall']);
const fallback = 'Prompt usage unavailable | Session usage unavailable';
const hash = (value) => createHash('sha256').update(value).digest('hex');
function object(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value : {};
}
function text(value) {
    return typeof value === 'string' ? value : undefined;
}
export function integer(value) {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
        return BigInt(value);
    }
    if (typeof value === 'string' && /^\d+$/.test(value))
        return BigInt(value);
    return null;
}
function fixed(value, divisor, decimals) {
    const scale = 10n ** BigInt(decimals);
    const rounded = (value * scale + divisor / 2n) / divisor;
    return `${rounded / scale}.${(rounded % scale).toString().padStart(decimals, '0')}`;
}
export function formatUsage(value) {
    const nano = integer(value);
    if (nano === null)
        return 'unavailable';
    const usd = nano > 0n && nano < 100000000n ? '<$0.001' : `$${fixed(nano, 100000000000n, 3)}`;
    return `${fixed(nano, 1000000000n, 3).replace(/\.?0+$/, '')} AIC / ${usd}`;
}
function clean(value) {
    return String(value).replace(/[\u0000-\u001f\u007f-\u009f]/g, '').slice(0, 100);
}
// Only retained accounting metadata leaves the streaming parser.
export function metadata(input) {
    const event = object(input);
    const d = object(event.data);
    const common = {
        type: text(event.type) ?? 'invalid',
        id: text(event.id),
        parentId: text(event.parentId),
    };
    if (common.type === 'user.message') {
        return { ...common, interactionId: text(d.interactionId) };
    }
    if (common.type === 'assistant.turn_start') {
        return { ...common, interactionId: text(d.interactionId) };
    }
    if (common.type === 'assistant.message') {
        return {
            ...common, interactionId: text(d.interactionId),
            usageKey: typeof d.apiCallId === 'string' ? hash(d.apiCallId) : undefined,
            final: !Array.isArray(d.toolRequests) || !d.toolRequests.length,
        };
    }
    if (common.type === 'session.usage_record') {
        const u = object(d.usage);
        const a = object(u.accounting);
        const usage = object(u.copilotUsage);
        const provider = object(u.provider);
        const key = typeof a.usageId === 'string'
            ? hash(a.usageId)
            : typeof a.sequence === 'number' && Number.isSafeInteger(a.sequence) && typeof a.sourceSessionId === 'string'
                ? hash(`${a.sourceSessionId}:${a.sequence}`) : undefined;
        return {
            ...common, usageKey: key, sourceSessionId: text(a.sourceSessionId),
            nano: integer(usage.totalNanoAiu)?.toString(),
            requests: typeof u.cost === 'number' && Number.isFinite(u.cost) && u.cost >= 0 ? u.cost : null,
            quality: text(u.aiCreditsStatus),
            model: typeof u.modelDisplayName === 'string' ? clean(u.modelDisplayName)
                : typeof u.model === 'string' ? clean(u.model) : undefined,
            provider: text(provider.kind),
        };
    }
    if (common.type === 'session.usage_checkpoint') {
        return { ...common, nano: integer(d.totalNanoAiu)?.toString() };
    }
    return common;
}
export function summarize(events, sessionId) {
    const nodes = new Map();
    const interactions = new Map();
    const prompts = [];
    const records = new Map();
    const messages = new Map();
    let checkpoint = null;
    let malformed = false;
    for (const [index, event] of events.entries()) {
        if (event.type === 'invalid') {
            malformed = true;
            continue;
        }
        if (event.id && nodes.has(event.id))
            continue;
        let promptId = event.parentId ? nodes.get(event.parentId)?.promptId : undefined;
        if (event.type === 'user.message') {
            promptId = event.id;
            if (!promptId || !event.interactionId)
                malformed = true;
            const prompt = {
                id: promptId ?? `unknown-${index}`, ordinal: prompts.length + 1,
                nano: 0n, requests: 0, models: new Set(), quality: 'unavailable',
                records: 0, missing: false, started: false, final: false, completed: false,
            };
            prompts.push(prompt);
            if (event.interactionId)
                interactions.set(event.interactionId, prompt.id);
        }
        else if (event.interactionId) {
            // A queued user event can be on the parent chain of a different active turn.
            promptId = interactions.get(event.interactionId);
        }
        if (event.id)
            nodes.set(event.id, { promptId });
        const prompt = prompts.find(p => p.id === promptId);
        if (event.type === 'assistant.turn_start' && prompt)
            prompt.started = true;
        if (event.type === 'assistant.message') {
            if (event.usageKey && prompt)
                messages.set(event.usageKey, prompt.id);
            if (prompt && event.final)
                prompt.final = true;
        }
        if (event.type === 'session.usage_record') {
            const key = event.usageKey ?? event.id;
            if (!key) {
                malformed = true;
                continue;
            }
            const previous = records.get(key);
            if (!previous) {
                records.set(key, {
                    ...event, index, promptId: event.sourceSessionId === sessionId ? promptId : undefined,
                });
            }
            else {
                if (previous.nano !== event.nano || previous.quality !== event.quality) {
                    records.set(key, { ...previous, ...event, index: previous.index });
                }
            }
        }
        if (event.type === 'session.usage_checkpoint' && event.nano !== undefined) {
            checkpoint = { index, nano: BigInt(event.nano) };
            if (prompt?.final)
                prompt.completed = true;
        }
    }
    const promptMap = new Map(prompts.map(p => [p.id, p]));
    let total = 0n;
    let beforeCheckpoint = 0n;
    let afterCheckpoint = 0n;
    let missing = malformed;
    let known = 0;
    let requests = 0;
    let unattributed = 0n;
    let hasCopilot = false;
    for (const record of records.values()) {
        const nano = integer(record.nano);
        const promptId = (record.usageKey ? messages.get(record.usageKey) : undefined) ?? record.promptId;
        const prompt = promptId ? promptMap.get(promptId) : undefined;
        const incomplete = record.quality !== 'complete';
        hasCopilot ||= record.provider === 'copilot';
        if (nano !== null) {
            known++;
            total += nano;
            if (checkpoint && record.index < checkpoint.index)
                beforeCheckpoint += nano;
            else
                afterCheckpoint += nano;
        }
        missing ||= nano === null && record.provider === 'copilot' && record.quality !== undefined;
        missing ||= nano !== null && incomplete;
        requests += record.requests ?? 0;
        if (!prompt) {
            unattributed += nano ?? 0n;
            continue;
        }
        prompt.records++;
        prompt.nano += nano ?? 0n;
        prompt.requests += record.requests ?? 0;
        prompt.missing ||= nano === null || incomplete;
        if (record.model)
            prompt.models.add(record.model);
        if (nano !== null && prompt.quality === 'unavailable')
            prompt.quality = 'complete';
    }
    if (checkpoint) {
        if (checkpoint.nano < beforeCheckpoint)
            missing = true;
        total = checkpoint.nano < beforeCheckpoint ? total : checkpoint.nano + afterCheckpoint;
        known++;
        if (checkpoint.nano > beforeCheckpoint) {
            unattributed += checkpoint.nano - beforeCheckpoint;
        }
    }
    const attributionGap = unattributed > 0n || malformed;
    const creditsAvailable = known > (checkpoint ? 1 : 0) || (checkpoint?.nano ?? 0n) > 0n;
    const billing = creditsAvailable ? 'credits' : hasCopilot ? 'legacy' : 'unavailable';
    const summarizedPrompts = prompts.map(({ missing: promptMissing, ...prompt }) => ({
        ...prompt,
        quality: prompt.quality !== 'unavailable' && (promptMissing || attributionGap)
            ? 'partial' : prompt.quality,
        nano: prompt.nano.toString(),
        models: [...prompt.models].sort(),
    }));
    return {
        schemaVersion: 1, sessionId, billing, totalNanoAiu: total.toString(),
        quality: known ? missing ? 'partial' : 'complete' : 'unavailable',
        requests, unattributedNanoAiu: unattributed.toString(), prompts: summarizedPrompts,
    };
}
export async function scan(transcript, sessionId) {
    const info = await stat(transcript);
    const eventsPath = info.isDirectory() ? path.join(transcript, 'events.jsonl') : transcript;
    const eventsInfo = info.isDirectory() ? await stat(eventsPath) : info;
    if (!eventsInfo.isFile())
        throw new Error('Session events are not a file');
    if (eventsInfo.size > 64 * 1024 * 1024)
        throw new Error('Transcript exceeds size limit');
    const stream = createReadStream(eventsPath, { encoding: 'utf8' });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    const events = [];
    stream.on('error', () => lines.close());
    try {
        for await (const line of lines) {
            if (!line.trim())
                continue;
            try {
                events.push(metadata(JSON.parse(line)));
            }
            catch {
                events.push({ type: 'invalid' });
            }
        }
        if (stream.errored)
            throw stream.errored;
    }
    finally {
        lines.close();
        stream.destroy();
    }
    return summarize(events, sessionId);
}
export function render(summary) {
    if (summary.billing === 'unavailable')
        return fallback;
    const active = summary.prompts.findLast(p => !p.completed && p.started);
    const last = summary.prompts.findLast(p => p.completed);
    const prompt = active ?? last;
    const label = active ? `Current #${active.ordinal}` : prompt ? `Last #${prompt.ordinal}` : 'Last';
    const model = prompt?.models.length ? prompt.models.map(clean).join(', ') : 'model unknown';
    if (summary.billing === 'legacy') {
        return `${label}: ${prompt?.requests ?? 'unavailable'} requests | ${model} | Session: ${summary.requests} requests`;
    }
    const amount = prompt && prompt.quality !== 'unavailable' ? formatUsage(prompt.nano) : 'unavailable';
    const suffix = prompt?.quality === 'partial' ? ' (partial)' : active ? ' (running)' : '';
    const sessionSuffix = summary.quality === 'partial' ? ' (partial)' : '';
    const gap = (integer(summary.unattributedNanoAiu) ?? 0n) > 0n ? ' | Includes unassigned session usage' : '';
    return `${label}: ${amount}${suffix} | ${model} | Session: ${formatUsage(summary.totalNanoAiu)} USD usage${sessionSuffix}${gap}`;
}
export function home(env = process.env) {
    return env.COPILOT_HOME ? path.resolve(env.COPILOT_HOME) : path.join(homedir(), '.copilot');
}
export function sessionPath(input, copilotHome) {
    const payload = object(input);
    const id = payload.session_id ?? payload.sessionId;
    if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) {
        throw new Error('Invalid session identifier');
    }
    return {
        id,
        transcript: typeof payload.transcript_path === 'string' && payload.transcript_path
            ? path.resolve(payload.transcript_path)
            : path.join(copilotHome, 'session-state', id, 'events.jsonl'),
        state: path.join(copilotHome, 'prompt-cost', 'state', `${id}.json`),
    };
}
async function atomicWrite(filename, data) {
    await mkdir(path.dirname(filename), { recursive: true });
    const temporary = `${filename}.${process.pid}.${randomUUID()}.tmp`;
    try {
        await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
        await rename(temporary, filename);
    }
    finally {
        await rm(temporary, { force: true });
    }
}
async function locked(filename, operation) {
    await mkdir(path.dirname(filename), { recursive: true });
    const lock = `${filename}.lock`;
    let acquired = false;
    for (let attempt = 0; attempt < 10; attempt++) {
        try {
            const handle = await open(lock, 'wx', 0o600);
            try {
                await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
            }
            finally {
                await handle.close();
            }
            acquired = true;
            break;
        }
        catch (error) {
            if (error.code !== 'EEXIST')
                throw error;
            try {
                const owner = object(JSON.parse(await readFile(lock, 'utf8')));
                if (typeof owner.pid === 'number' && Number.isSafeInteger(owner.pid) && owner.pid > 0) {
                    try {
                        process.kill(owner.pid, 0);
                    }
                    catch (probe) {
                        if (probe.code === 'ESRCH')
                            await rm(lock, { force: true });
                    }
                }
            }
            catch { /* Another writer may still be creating its lock metadata. */ }
            await new Promise(resolve => setTimeout(resolve, 30));
        }
    }
    if (!acquired)
        throw new Error('Accounting writer busy');
    try {
        return await operation();
    }
    finally {
        await rm(lock, { force: true });
    }
}
async function readJson(filename, defaultValue) {
    try {
        return JSON.parse(await readFile(filename, 'utf8'));
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return defaultValue;
        throw error;
    }
}
function shellQuote(value, platform = process.platform) {
    if (/[\r\n]/.test(value))
        throw new Error('Invalid command path');
    if (platform === 'win32')
        return `'${value.replaceAll("'", "''")}'`;
    return `'${value.replaceAll("'", "'\\''")}'`;
}
export function commands(executable = process.execPath, script = program, platform = process.platform) {
    const args = `${shellQuote(executable, platform)} ${shellQuote(script, platform)}`;
    const hook = (mode) => `${platform === 'win32' ? '& ' : ''}${args} ${mode}`;
    // statusLine.command uses the host command shell rather than the hook shell.
    const statusline = platform === 'win32'
        ? `"${executable}" "${script}" statusline`
        : `${args} statusline`;
    return { hook, statusline };
}
export async function install(copilotHome = home()) {
    const settingsPath = path.join(copilotHome, 'settings.json');
    const hookPath = path.join(copilotHome, 'hooks', 'prompt-cost.json');
    const backupPath = path.join(copilotHome, 'prompt-cost', 'installation.json');
    await locked(backupPath, async () => {
        if (await readJson(backupPath, null))
            throw new Error('Already installed; uninstall before reinstalling');
        if (await readJson(hookPath, null))
            throw new Error('Existing prompt-cost hook file will not be overwritten');
        const settings = await readJson(settingsPath, {});
        if (settings.disableAllHooks === true)
            throw new Error('Hooks disabled; configuration decision required');
        if (settings.statusLine?.type && settings.statusLine.type !== 'command') {
            throw new Error('Existing status-line type requires explicit configuration');
        }
        if (settings.statusLine?.command)
            throw new Error('Existing custom footer requires explicit composition');
        const invocation = commands();
        const hookFile = {
            version: 1,
            hooks: Object.fromEntries([
                ['userPromptSubmitted', 'submitted'], ['agentStop', 'stopped'],
            ].map(([event, mode]) => [event, [{
                        type: 'command',
                        [process.platform === 'win32' ? 'powershell' : 'bash']: invocation.hook(mode),
                        timeoutSec: 5,
                    }]])),
        };
        const backup = {
            statusLine: settings.statusLine ?? null,
            showCustom: settings.footer?.showCustom ?? null,
            command: invocation.statusline, hookFile,
        };
        await atomicWrite(backupPath, backup);
        try {
            await atomicWrite(hookPath, hookFile);
            settings.statusLine = { ...settings.statusLine, command: invocation.statusline, refreshInterval: 3 };
            settings.footer = { ...settings.footer, showCustom: true };
            await atomicWrite(settingsPath, settings);
        }
        catch (error) {
            await rm(hookPath, { force: true });
            await rm(backupPath, { force: true });
            throw error;
        }
    });
}
export async function uninstall(copilotHome = home()) {
    const backupPath = path.join(copilotHome, 'prompt-cost', 'installation.json');
    await locked(backupPath, async () => {
        const backup = await readJson(backupPath, null);
        if (!backup)
            throw new Error('No installation record');
        const settingsPath = path.join(copilotHome, 'settings.json');
        const settings = await readJson(settingsPath, {});
        const hookPath = path.join(copilotHome, 'hooks', 'prompt-cost.json');
        const hook = await readJson(hookPath, null);
        if (hook && JSON.stringify(hook) !== JSON.stringify(backup.hookFile)) {
            throw new Error('Hook changed since installation; preserve it and resolve manually');
        }
        if (settings.statusLine?.command !== backup.command) {
            throw new Error('Footer changed since installation; preserve it and resolve manually');
        }
        if (backup.statusLine?.command === undefined)
            delete settings.statusLine.command;
        else
            settings.statusLine.command = backup.statusLine.command;
        if (settings.statusLine.refreshInterval === 3) {
            if (backup.statusLine?.refreshInterval === undefined)
                delete settings.statusLine.refreshInterval;
            else
                settings.statusLine.refreshInterval = backup.statusLine.refreshInterval;
        }
        if (!Object.keys(settings.statusLine).length)
            delete settings.statusLine;
        if (settings.footer?.showCustom === true) {
            if (backup.showCustom === null)
                delete settings.footer.showCustom;
            else
                settings.footer.showCustom = backup.showCustom;
        }
        if (settings.footer && !Object.keys(settings.footer).length)
            delete settings.footer;
        await atomicWrite(settingsPath, settings);
        await rm(hookPath, { force: true });
        await rm(backupPath, { force: true });
    });
}
async function main() {
    const mode = process.argv[2];
    if (!modes.has(mode))
        throw new Error('Use submitted, stopped, statusline, inspect, install, or uninstall');
    if (mode === 'install') {
        await install();
        console.log('Installed prompt-cost hooks and footer. Start a new CLI session to load hooks.');
        return;
    }
    if (mode === 'uninstall') {
        await uninstall();
        console.log('Removed prompt-cost hooks and restored footer settings. Accounting state retained.');
        return;
    }
    let input = '';
    for await (const chunk of process.stdin) {
        input += chunk;
        if (input.length > 2 * 1024 * 1024)
            throw new Error('Input exceeds size limit');
    }
    const location = sessionPath(JSON.parse(input), home());
    const summary = await locked(location.state, async () => {
        const result = await scan(location.transcript, location.id);
        await atomicWrite(location.state, result);
        return result;
    });
    if (mode === 'statusline')
        console.log(render(summary));
    if (mode === 'inspect')
        console.log(JSON.stringify(summary, null, 2));
}
if (process.argv[1] && path.resolve(process.argv[1]) === program) {
    main().catch(error => {
        const mode = process.argv[2];
        if (mode === 'statusline')
            console.log(fallback);
        else if (mode === 'install' || mode === 'uninstall' || mode === 'inspect') {
            console.error(`Prompt cost: ${error instanceof Error ? error.message : String(error)}`);
            process.exitCode = 1;
        }
        // Lifecycle failures must not interfere with the agent or leak its payload.
    });
}
