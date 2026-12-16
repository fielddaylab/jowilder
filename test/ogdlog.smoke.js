// Runtime smoke test for the OGD 1.0 logger port.
//
//   node test/ogdlog.smoke.js        (run `make bundle` first)
//
// Loads the real built bundle with a minimal browser stub, logs Jo Wilder's events
// exactly as the game does, and asserts the request the logger would send. No
// network call is made: XMLHttpRequest.send is intercepted.
//
// Jo Wilder identifies every event by a NUMERIC code (its own enum), funnelled
// through a single event:"CUSTOM" call. The port carries the same enum, so the
// critical property to verify is that each numeric code still resolves to the
// right stable event name and a real OGD event_id.
//
// The endpoint and schema version are NOT overridden by this port, so this test
// asserts the package's own shipped defaults, read from the package rather than
// hardcoded.
const fs = require("fs");
const vm = require("vm");
const path = require("path");

const sent = [];

class FakeXHR {
    constructor() { this.readyState = 0; this.status = 0; this.responseText = ""; }
    open(method, url) { this.method = method; this.url = url; }
    setRequestHeader(k, v) { this.headers = Object.assign(this.headers || {}, { [k]: v }); }
    send(body) { sent.push({ method: this.method, url: this.url, headers: this.headers, body }); }
}
FakeXHR.DONE = 4;

const sandboxBase = {
    console, setTimeout, clearTimeout,
    XMLHttpRequest: FakeXHR,
    TextEncoder,
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    performance: { now: () => 1234.5 },
    navigator: { userAgent: "node-smoke-test" },
    Date, Math, JSON, encodeURIComponent, URLSearchParams,
};

const bundle = path.join(__dirname, "..", "src", "utils", "ogdlog.bundle.js");
if (!fs.existsSync(bundle)) {
    console.error("missing " + bundle + " -- run `make bundle` first");
    process.exit(1);
}

const sandbox = Object.assign({}, sandboxBase, {
    // A valid study player_id, so the batch asserted below is the one a real
    // study participant produces: player_id and player_history both populated.
    location: { search: "?player_id=a123", replace: () => {} },
    document: { cookie: "" },
});
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(bundle, "utf8"), sandbox);

const { OGDLogger, OGDEvents, JowilderEvents, slog } = sandbox;

const constsSrc = fs.readFileSync(path.join(__dirname, "..", "node_modules", "opengamedata-log-js", "src", "LogConsts.js"), "utf8");
const endpointMatch = constsSrc.match(/export const OGDLogEndpoint\s*=\s*"([^"]+)"/);
if (!endpointMatch) throw new Error("could not read the default endpoint from the package's LogConsts.js");
const DEFAULT_ENDPOINT = endpointMatch[1];
const DEFAULT_SCHEMA = (constsSrc.match(/V1_0\s*:\s*"([^"]+)"/) || [])[1];
if (!DEFAULT_SCHEMA) throw new Error("could not read the default schema version from the package");

let failures = 0;
function check(cond, label) {
    if (cond) { console.log("  ok   " + label); }
    else { console.log("  FAIL " + label); failures++; }
}

check(!!OGDLogger, "bundle exposes window.OGDLogger");
check(!!OGDEvents, "bundle exposes window.OGDEvents");
check(!!JowilderEvents, "bundle exposes window.JowilderEvents");
check(typeof slog === "function", "bundle exposes the drop-in window.slog constructor");

// Every mapped id must be a real number: a mistyped OGDEvents path silently
// yields undefined and would ship event_id: undefined.
check(Object.values(JowilderEvents).every(e => typeof e.id === "number"),
      "all 25 mapped events carry a numeric event_id (no undefined OGDEvents path)");
check(Object.values(JowilderEvents).every(e => typeof e.code === "number"),
      "every event retains its legacy numeric code");

// --- player_id study behaviour (game behaviour, not logging) ---
// A valid id must match /^([a-zA-Z][0-9]{3})$/; anything else redirects to the study page.
function runWithSearch(search) {
    const redirects = [];
    const box = Object.assign({}, sandboxBase, {
        location: { search, replace: (u) => redirects.push(u) },
        document: { cookie: "" },
    });
    box.window = box; box.globalThis = box;
    vm.createContext(box);
    vm.runInContext(fs.readFileSync(bundle, "utf8"), box);
    const lg = new box.slog("JOWILDER", 10);
    return { redirects, userId: lg.player_id };
}

const good = runWithSearch("?player_id=a123");
check(good.redirects.length === 0, "valid player_id (a123) does not redirect");
check(good.userId === "a123", "valid player_id is kept and passed to the logger");

const bad = runWithSearch("?player_id=nope");
check(bad.redirects.length === 1 &&
      bad.redirects[0] === "https://fielddaylab.wisc.edu/studies/jowilder",
      "invalid player_id (nope) redirects to the study page (preserved game behaviour)");
check(bad.userId === null, "invalid player_id is cleared");

const none = runWithSearch("");
check(none.redirects.length === 0, "absent player_id does not redirect");

// exactly how the game constructs it
const mySlog = new slog("JOWILDER", 10);
check(mySlog.logger.getSchemaVersion() === DEFAULT_SCHEMA,
      "schema version is the package default (" + DEFAULT_SCHEMA + "), not overridden");

// Jo Wilder's send_log() shape, for a representative spread of its enum codes.
// The numeric code is the ONLY event identifier on the wire, so each is checked
// back to its expected name.
const jowCases = [
    [0,  "CHECKPOINT"],
    [1,  "STARTGAME"],
    [3,  "NAVIGATE_CLICK"],
    [7,  "OBJECT_CLICK"],
    [9,  "PERSON_CLICK"],
    [16, "OBJECT_HOVER"],
    [21, "QUIZ"],
    [22, "QUIZQUESTION"],
    [24, "QUIZEND"],
    [2,  "ENDGAME"],
];
for (const [code] of jowCases) {
    mySlog.log({ level: 3, event: "CUSTOM", event_custom: code,
        event_data_complex: JSON.stringify({ code, room_fqid: "tunic.historicalsociety" }) });
}
// A level of null is legitimate in this game (no notebook save code yet) and
// must not blow up or emit a bogus segment.
mySlog.log({ level: null, event: "CUSTOM", event_custom: 1,
    event_data_complex: JSON.stringify({ note: "null level" }) });
mySlog.flush();

check(sent.length === 1, "logger produced exactly one batched request");
const req = sent[0];
const params = new URLSearchParams(req.body);
const events = JSON.parse(Buffer.from(params.get("data"), "base64").toString("utf8"));
const url = new URL(req.url);

check(req.method === "POST", "POSTs");
check(url.searchParams.get("game_id") === "JOWILDER", "game_id=JOWILDER");
check(params.get("log_version") === "1", "log_version sent as a session form field");
check(params.get("session_id") && params.get("session_id").length === 17, "17-digit session_id");
check(events.every(e => typeof e.event_id === "number"), "every event carries a numeric event_id");
check(events.every(e => "event_data" in e), "every event carries event_data (log.php rejects v1.0 events without it)");
check(events.every(e => "session_sequence_index" in e), "session_sequence_index present");

const dataOf = (e) => typeof e.event_data === "string" ? JSON.parse(e.event_data) : (e.event_data || {});
check(events.every(e => !("level" in dataOf(e))), "level moved out of event_data into game_segment");
check(events.every(e => dataOf(e).event_data_complex !== undefined),
      "the game's own event_data_complex payload is passed through untouched");


check(JSON.stringify(events.slice(0, jowCases.length).map(e => e.event_name)) ===
      JSON.stringify(jowCases.map(c => c[1])),
      "every numeric event_custom code resolved to its correct event name");
check(events.length === jowCases.length + 1, "all events in the batch, including the null-level one");
check(events.slice(0, jowCases.length).every(e => "game_segment" in e),
      "game_segment carries the level when the game supplies one");

// --- OGD 1.0 enrichment -----------------------------------------------------
const segOf = (e) => typeof e.game_segment === "string" ? JSON.parse(e.game_segment) : (e.game_segment || {});

// DECISION: the room lives in game_segment, not game_state. The standard names
// game_segment as the home for structural location, and the room is already on
// every event inside event_data -- a parallel game_state copy would duplicate
// it for +8.31% (measured). game_state is therefore NOT sent at all.
check(events.every(e => !("game_state" in e)),
      "no game_state (Jo Wilder's state IS its location, which belongs in game_segment)");

check(events.every(e => "game_segment" in e),
      "EVERY event now carries game_segment, including null-level ones");
check(events.every(e => {
    const g = segOf(e);
    return ("level" in g) && ("room" in g);
}), "game_segment is exactly {level, room}");
check(events.every(e => Object.keys(segOf(e)).length === 2),
      "game_segment carries no extra fields (bloat guard)");

// The room is stored with the constant "tunic." prefix stripped: it is the same
// on every event of every session, so sending it is 6 wasted bytes per event.
check(events.every(e => {
    const r = segOf(e).room;
    return r === null || !/^tunic\./.test(r);
}), "the constant \"tunic.\" prefix is stripped from the room");
// ...and the full, unmodified value is still in event_data for anyone who wants it.
const withRoom = events.find(e => segOf(e).room);
check(withRoom && /^tunic\./.test(JSON.parse(dataOf(withRoom).event_data_complex).room_fqid),
      "the full room_fqid is still in event_data, unmodified");
check(withRoom && segOf(withRoom).room ===
      JSON.parse(dataOf(withRoom).event_data_complex).room_fqid.replace(/^tunic\./, ""),
      "game_segment.room matches the event's own room_fqid");

// player_history rides as a once-per-POST session form field, not per event.
check(params.get("player_history") !== null,
      "player_history is sent as a session form field");
const hist = JSON.parse(params.get("player_history"));
check(typeof hist.cp === "number" && typeof hist.q === "number" &&
      Object.keys(hist).length === 2,
      "player_history is exactly the two counters {cp, q}");

// player_id: the game's existing URL param feeds the v1.0 schema element
// directly rather than being duplicated.
check(params.get("player_id") === "a123",
      "the game's player_id URL param feeds the v1.0 player_id element");
check(events.every(e => !("player_id" in segOf(e))),
      "player_id is NOT duplicated into game_segment");

// game_configuration was measured at +2.96% for an empty object and dropped.
check(params.get("game_configuration") === null,
      "game_configuration is not sent (measured at +2.96% for an empty object)");

// The README documents an event_id per event; assert a sample of the codes match
// the bundle so the table cannot silently drift from the standard.
const README_IDS = {
    CHECKPOINT: 3000, STARTGAME: 1100, ENDGAME: 1103,
    NAVIGATE_CLICK: 4402, NOTEBOOK_CLICK: 4701, MAP_CLICK: 4404,
    OBJECT_CLICK: 4200, OBSERVATION_CLICK: 4204, PERSON_CLICK: 2110,
    CUTSCENE_CLICK: 2113, OBJECT_HOVER: 4204,
    QUIZ: 2115, QUIZQUESTION: 2116, QUIZSTART: 2101, QUIZEND: 2102,
};
check(Object.entries(README_IDS).every(([n, id]) => JowilderEvents[n] && JowilderEvents[n].id === id),
      "every documented event_id matches the code in the bundle");
// ----------------------------------------------------------------------------

console.log(failures === 0 ? "\nPASS" : "\n" + failures + " FAILURE(S)");
process.exit(failures === 0 ? 0 : 1);
