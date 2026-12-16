// Byte measurement for the OGD 1.0 enrichment round -- Jo Wilder.
//
//   node test/ogdbytes.js          (run `make bundle` first)
//   node test/ogdbytes.js --json   (machine-readable)
//
// Measures MEAN BYTES PER EVENT ON THE WIRE, baseline vs enriched, by capturing
// the ACTUAL POST bodies the real bundled logger sends. Nothing here is an
// estimate: every byte counted comes from a captured request body.
//
// Baseline  = the OGD1.0 branch HEAD shim, bundled fresh from
//             `git show OGD1.0:src/utils/ogdlog.entry.js` (event_id and
//             game_segment already present from the migration PR; game_state,
//             player_history and game_configuration unset).
// Enriched  = the working-tree shim, i.e. this round's plan as implemented.
//
// Building the baseline from git rather than toggling flags in the enriched shim
// is deliberate: it measures the two real artifacts against each other, so the
// number cannot drift as the implementation changes.
//
// WHY EVENTS ARE DRIVEN ONE PER TICK: the logger flushes on setTimeout(0), and
// in a browser each user action lands in its own task, so a POST usually carries
// ONE event. The per-POST session fields (player_history, game_configuration,
// player_id, platform...) are therefore paid per event in practice. Batching the
// whole session into one POST would badly understate their cost, so the harness
// reproduces the browser's timing instead.
"use strict";
const fs = require("fs");
const vm = require("vm");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const REPO = path.join(__dirname, "..");

// A real browser UA. The package copies navigator.userAgent into `platform`
// automatically, so a short fake UA would shrink the baseline and inflate the
// enrichment percentage.
const REAL_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const ENRICHED_BUNDLE = path.join(REPO, "src", "utils", "ogdlog.bundle.js");
if (!fs.existsSync(ENRICHED_BUNDLE)) {
    console.error("missing " + ENRICHED_BUNDLE + " -- run `make bundle` first");
    process.exit(1);
}

// Bundles the branch-head (pre-enrichment) shim to a temp file, so the baseline
// is the real previous artifact rather than a flag-toggled approximation.
function buildBaselineBundle() {
    const ref = process.env.OGD_BASELINE_REF || "OGD1.0";
    const rel = "src/utils/ogdlog.entry.js";
    const src = execFileSync("git", ["show", ref + ":" + rel], { cwd: REPO, maxBuffer: 1 << 24 });
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ogdbase-"));
    // The entry must stay inside the repo: esbuild resolves the bare
    // "opengamedata-log-js" import relative to the entry file.
    const entry = path.join(REPO, "src", "utils", ".ogdlog.baseline.entry.js");
    const out = path.join(tmp, "baseline.bundle.js");
    fs.writeFileSync(entry, src);
    try {
        execFileSync("npx", ["esbuild", entry,
            "--bundle", "--format=iife", "--global-name=OGDLogBundle", "--target=es2017",
            "--alias:firebase/app=./src/utils/firebase-stub.js",
            "--alias:firebase/analytics=./src/utils/firebase-stub.js",
            "--outfile=" + out,
        ], { cwd: REPO, stdio: ["ignore", "ignore", "pipe"] });
    } finally {
        fs.unlinkSync(entry);
    }
    return out;
}

function makeSandbox(bundleSrc) {
    const sent = [];
    class FakeXHR {
        constructor() { this.readyState = 0; this.status = 200; this.responseText = ""; }
        open(m, u) { this.method = m; this.url = u; }
        setRequestHeader() {}
        send(body) {
            sent.push(body);
            // A real XMLHttpRequest assigns onreadystatechange AFTER send()
            // returns, so the 200 must be acknowledged on a later tick. Calling
            // it synchronously here would leave the logger's _flushing latched
            // true and silently capture only the first POST of the session.
            setTimeout(() => {
                this.readyState = 4;
                if (this.onreadystatechange) this.onreadystatechange();
            }, 0);
        }
    }
    FakeXHR.DONE = 4;
    const box = {
        console: { log: () => {}, warn: () => {}, error: () => {} },
        setTimeout, clearTimeout,
        XMLHttpRequest: FakeXHR,
        TextEncoder,
        btoa: (s) => Buffer.from(s, "binary").toString("base64"),
        performance: { now: () => Date.now() },
        navigator: { userAgent: REAL_UA },
        Date, Math, JSON, encodeURIComponent, URLSearchParams,
        location: { search: "?player_id=a123", replace: () => {} },
        document: { cookie: "" },
    };
    box.window = box; box.globalThis = box;
    vm.createContext(box);
    vm.runInContext(bundleSrc, box);
    return { box, sent };
}

// ---------------------------------------------------------------------------
// REPRESENTATIVE SESSION, derived from the LOG_* enum and the call sites in
// src/utils/log_events.js.
//
// Jo Wilder is a point-and-click historical adventure: the player moves between
// rooms, hovers over objects and people to see what is interactive, clicks to
// inspect or talk, works through cutscene dialog, and answers quizzes. HOVER
// events dominate by a wide margin -- the enum devotes nine codes (12-20) to
// them, and hovering is how the player reads a room.
//
// Modelled on four rooms, each with: 14 hovers (a mix of object/person/
// observation/navigate targets), 5 clicks, and 3 cutscene advances. Plus the
// session frame: 1 STARTGAME, 4 CHECKPOINTs (one per room), a quiz
// (1 QUIZSTART + 1 QUIZ + 4 QUIZQUESTION + 1 QUIZEND), and 1 ENDGAME.
//
//   4 * (14 + 5 + 3) = 88, + 1 + 4 + 7 + 1 = 101 events.
//
// NOTE ON `level`: send_log() derives it from the notebook save code and it is
// legitimately NULL until the player opens the notebook. The first room's events
// therefore carry a null level, exercising the room-only game_segment path.
// ---------------------------------------------------------------------------
const ROOMS = [
    "tunic.historicalsociety.entry",
    "tunic.historicalsociety.collection",
    "tunic.humanecology.frontdesk",
    "tunic.drycleaner.frontdesk",
];

// Builds the session as a list of {kind, make} steps. `make` returns the exact
// legacy log_data object send_log() assembles: the flattened payload is already
// stringified into event_data_complex.
function buildSession() {
    const steps = [];
    // code -> name comes from JOWILDER_EVENT_TABLE; the numeric code is the wire
    // value the game actually sends.
    const CODE = {
        CHECKPOINT: 0, STARTGAME: 1, ENDGAME: 2,
        OBJECT_CLICK: 7, OBSERVATION_CLICK: 8, PERSON_CLICK: 9, CUTSCENE_CLICK: 10,
        OBJECT_HOVER: 16, OBSERVATION_HOVER: 17, PERSON_HOVER: 18, NAVIGATE_HOVER: 12,
        QUIZ: 21, QUIZQUESTION: 22, QUIZSTART: 23, QUIZEND: 24,
    };

    // send_log() shape: level + event:"CUSTOM" + numeric event_custom + the
    // flattened log_data as a JSON string.
    const mk = (code, level, extra) => () => ({
        level: level,
        event: "CUSTOM",
        event_custom: code,
        event_data_complex: JSON.stringify(Object.assign({
            room_fqid: extra.room,
            type: extra.type,
            subtype: extra.subtype,
            fqid: extra.fqid,
            name: extra.name || "basic",
        }, extra.rest || {})),
    });

    steps.push({ kind: "STARTGAME", make: mk(CODE.STARTGAME, null, {
        room: ROOMS[0], type: "startgame", subtype: "undefined", fqid: 0,
        rest: { save_code: "abcd1234", fullscreen: 0, music: 1, hq: 1 },
    })});

    ROOMS.forEach((room, r) => {
        // level is null until the notebook is first opened, which happens in
        // room 2; before that every event legitimately carries a null level.
        const level = r === 0 ? null : r;

        steps.push({ kind: "CHECKPOINT", make: mk(CODE.CHECKPOINT, level, {
            room: room, type: "checkpoint", subtype: "undefined", fqid: 0,
            rest: { save_code: "abcd123" + r },
        })});

        const hoverTargets = [
            [CODE.OBJECT_HOVER, "object"], [CODE.PERSON_HOVER, "person"],
            [CODE.OBSERVATION_HOVER, "observation"], [CODE.NAVIGATE_HOVER, "navigate"],
        ];
        for (let i = 0; i < 14; i++) {
            const [code, subtype] = hoverTargets[i % hoverTargets.length];
            steps.push({ kind: "HOVER", make: mk(code, level, {
                room: room, type: "hover", subtype: subtype,
                fqid: subtype + "_" + (i % 6),
                rest: { start_time: 10432 + i * 900, end_time: 10923 + i * 900 },
            })});
        }
        for (let i = 0; i < 5; i++) {
            const [code, subtype] = [
                [CODE.OBJECT_CLICK, "object"], [CODE.OBSERVATION_CLICK, "observation"],
                [CODE.PERSON_CLICK, "person"],
            ][i % 3];
            steps.push({ kind: "CLICK", make: mk(code, level, {
                room: room, type: "click", subtype: subtype,
                fqid: subtype + "_" + i,
                rest: { screen_coor: [612, 344], room_coor: [218.5, 129.25] },
            })});
        }
        for (let i = 0; i < 3; i++) {
            steps.push({ kind: "CUTSCENE_CLICK", make: mk(CODE.CUTSCENE_CLICK, level, {
                room: room, type: "click", subtype: "cutscene",
                fqid: "cutscene_" + i,
                rest: { text_fqid: room + ".cutscene_" + i, cur_cmd_type: 1, cur_cmd_fqid: "speak_" + i },
            })});
        }
    });

    const quizRoom = ROOMS[ROOMS.length - 1];
    const quizLevel = ROOMS.length - 1;
    steps.push({ kind: "QUIZSTART", make: mk(CODE.QUIZSTART, quizLevel, {
        room: quizRoom, type: "quizstart", subtype: "undefined", fqid: 0, rest: { quiz_number: 1 },
    })});
    steps.push({ kind: "QUIZ", make: mk(CODE.QUIZ, quizLevel, {
        room: quizRoom, type: "quiz", subtype: "undefined", fqid: 0, rest: { quiz_number: 1 },
    })});
    for (let i = 0; i < 4; i++) {
        steps.push({ kind: "QUIZQUESTION", make: mk(CODE.QUIZQUESTION, quizLevel, {
            room: quizRoom, type: "quizquestion", subtype: "undefined", fqid: 0,
            rest: { quiz_number: 1, question_number: i + 1, response_index: 2, response: "answer_b" },
        })});
    }
    steps.push({ kind: "QUIZEND", make: mk(CODE.QUIZEND, quizLevel, {
        room: quizRoom, type: "quizend", subtype: "undefined", fqid: 0,
        rest: { quiz_number: 1, num_correct: 3 },
    })});

    steps.push({ kind: "ENDGAME", make: mk(CODE.ENDGAME, quizLevel, {
        room: quizRoom, type: "endgame", subtype: "undefined", fqid: 0, rest: { save_code: "zzzz9999" },
    })});
    return steps;
}

// Per-field probes, applied to the BASELINE bundle so each field's cost is
// measured in isolation against the unenriched artifact.
//
//  game_segment.room:  the room, lifted out of event_data into game_segment
//                      (the standard's home for structural location) with the
//                      constant "tunic." prefix stripped.
//  player_history:     cumulative progress not visible in a single session.
//  game_state:         MEASURED AND REJECTED -- see the README. Jo Wilder's
//                      interesting state IS its location, and that belongs in
//                      game_segment; a parallel game_state would duplicate it.
//                      Probed here as a room copy to show what it would cost.
//  game_configuration: MEASURED AND REJECTED. Jo Wilder has no developer-set
//                      simulation parameters, so this would ship a literal
//                      `{}` on every POST for zero information.
const PROBES = {
    game_segment_room: (lg, st) => lg.setGameSegment({ level: st.level, room: st.room }),
    player_history: (lg, st) => lg.setUserId("a123", { cp: st.checkpoints, q: st.quizQuestions }),
    game_state: (lg, st) => lg.setGameState({ room: st.room }),
    game_configuration: (lg) => lg.setGameConfiguration({}),
};

// The fields the shipped plan actually sends.
const SHIPPED = ["game_segment_room", "player_history"];

// NOTE ON READING THE PER-FIELD TABLE FOR THIS GAME: the shipped probes sum to
// less than the measured enriched total, and that gap is real coverage, not an
// accounting error. The branch-head shim sent NO game_segment at all on events
// with a null `level` (the notebook save code is null until the player first
// opens the notebook), so those events reported no location whatsoever. The
// enriched shim sends a room-only segment there instead. Verified directly: for
// a null-level hover the baseline emits no game_segment field, the enriched
// build emits {"level":null,"room":"historicalsociety.entry"}. The probe runs
// against the baseline bundle, which still suppresses those events, so it
// under-counts what the real change delivers.

// Drives the representative session through one bundle. `probes` is only used
// for per-field attribution against the baseline bundle; the enriched bundle is
// driven with no probes at all, since it enriches itself.
function runSession(bundleSrc, probes) {
    const { box, sent } = makeSandbox(bundleSrc);
    const mySlog = new box.slog("JOWILDER", 10);
    const steps = buildSession();
    const st = { level: null, room: null, checkpoints: 0, quizQuestions: 0 };

    return steps.reduce((p, step) => p.then(() => {
        const data = step.make();
        // keep the probe's simulated state moving, as the real game would
        const pay = JSON.parse(data.event_data_complex);
        if (typeof pay.room_fqid === "string") st.room = pay.room_fqid.replace(/^tunic\./, "");
        if (data.level !== null && data.level !== undefined) st.level = data.level;

        for (const f of probes) PROBES[f](mySlog.logger, st);
        mySlog.log(data);

        if (step.kind === "CHECKPOINT") st.checkpoints++;
        if (step.kind === "QUIZQUESTION") st.quizQuestions++;
        // two ticks: one for the logger's flush timer, one for the XHR ack
        return new Promise((r) => setTimeout(r, 0)).then(() => new Promise((r) => setTimeout(r, 0)));
    }), Promise.resolve()).then(() => {
        mySlog.flush();
        return new Promise((r) => setTimeout(r, 0));
    }).then(() => {
        const bytes = sent.reduce((n, b) => n + Buffer.byteLength(b, "utf8"), 0);
        const events = sent.reduce((n, b) => {
            const d = new URLSearchParams(b).get("data");
            return n + JSON.parse(Buffer.from(d, "base64").toString("utf8")).length;
        }, 0);
        return { bytes, events, posts: sent.length };
    });
}

async function main() {
    const baselineSrc = fs.readFileSync(buildBaselineBundle(), "utf8");
    const enrichedSrc = fs.readFileSync(ENRICHED_BUNDLE, "utf8");

    const baseline = await runSession(baselineSrc, []);
    const enriched = await runSession(enrichedSrc, []);

    // Sanity: the two bundles must describe the same session, or the comparison
    // is meaningless.
    if (baseline.events !== enriched.events) {
        console.error("baseline and enriched disagree on event count (" +
            baseline.events + " vs " + enriched.events + ") -- the shim is dropping events");
        process.exit(1);
    }

    // Per-field contribution: each field probed onto the baseline on its own.
    const perField = {};
    for (const f of Object.keys(PROBES)) {
        const r = await runSession(baselineSrc, [f]);
        perField[f] = r.bytes - baseline.bytes;
    }

    const delta = enriched.bytes - baseline.bytes;
    const pct = (delta / baseline.bytes) * 100;
    const out = {
        game: "JOWILDER",
        session: {
            events: baseline.events, posts: baseline.posts,
            description: "1 STARTGAME + " + ROOMS.length + " rooms x (1 CHECKPOINT + 14 HOVER" +
                " + 5 CLICK + 3 CUTSCENE_CLICK) + quiz (QUIZSTART + QUIZ + 4 QUIZQUESTION + QUIZEND)" +
                " + 1 ENDGAME",
        },
        baseline_bytes: baseline.bytes,
        enriched_bytes: enriched.bytes,
        delta_bytes: delta,
        delta_pct: Number(pct.toFixed(2)),
        baseline_bytes_per_event: Number((baseline.bytes / baseline.events).toFixed(1)),
        enriched_bytes_per_event: Number((enriched.bytes / enriched.events).toFixed(1)),
        per_field_bytes: perField,
        gate: pct < 20 ? "PASS (<20%)" : "FAIL (>=20%)",
    };

    if (process.argv.includes("--json")) {
        console.log(JSON.stringify(out, null, 2));
    } else {
        console.log("JOWILDER -- OGD 1.0 enrichment, measured from captured POST bodies\n");
        console.log("  session:           " + out.session.events + " events in " + out.session.posts + " POSTs");
        console.log("                     " + out.session.description);
        console.log("  baseline:          " + out.baseline_bytes + " B  (" + out.baseline_bytes_per_event + " B/event)");
        console.log("  enriched:          " + out.enriched_bytes + " B  (" + out.enriched_bytes_per_event + " B/event)");
        console.log("  delta:             +" + out.delta_bytes + " B  (+" + out.delta_pct + "%)");
        console.log("\n  per-field contribution (added to baseline alone):");
        for (const [k, v] of Object.entries(perField)) {
            console.log("    " + k.padEnd(20) + "+" + v + " B  (+" +
                ((v / baseline.bytes) * 100).toFixed(2) + "%)" +
                (SHIPPED.includes(k) ? "   SHIPPED" : "   dropped"));
        }
        console.log("\n  20% gate: " + out.gate);
    }
    return pct < 20 ? 0 : 2;
}

main().then((c) => process.exit(c)).catch((e) => { console.error(e); process.exit(1); });
