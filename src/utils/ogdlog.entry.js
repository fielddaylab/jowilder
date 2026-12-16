// Entry point bundled to src/utils/ogdlog.bundle.js by `npm run build:log` (esbuild).
//
// Jo Wilder loads its scripts as plain <script> tags, so the ES module package
// opengamedata-log-js cannot be imported by the game directly. This entry
// bundles it to an IIFE and re-publishes a `slog` constructor on window with
// the SAME signature the hand-rolled src/utils/simplelog.js had, so the call
// site in src/utils/log_events.js (`self.mySlog = new slog("JOWILDER", 10)`)
// and its single send_log() path keep working unchanged.
//
// This is a transport swap, not a redesign. Jo Wilder funnels EVERY event
// through one call shaped as:
//     { level, event: "CUSTOM", event_custom: <numeric code>, event_data_complex }
// where the numeric code comes from log_events.js's own LOG_* enum. That code is
// the only thing identifying the event, so this shim carries the same enum and
// uses it to recover a stable event NAME plus a real numeric event_id from the
// OpenGameData event standard. The payload is passed through untouched.
//
// The logging endpoint and schema version are deliberately NOT set here: the
// module's shipped defaults are used as-is (per David's ruling, OGD1.0 migration).
import { OGDLogger, OGDEvents } from "opengamedata-log-js";

// Carried over verbatim from the call site: new slog("JOWILDER", 10).
const LOG_VERSION = "1";

const E = OGDEvents;

// Jo Wilder's LOG_* enum, in declaration order, mapped onto the OpenGameData
// event standard. The index IS the wire value of event_custom, so this table
// must stay in the same order as the enum in src/utils/log_events.js.
//
// Click and hover events are distinguished by their target (navigate, notebook,
// map, notification, object, observation, person, cutscene, wildcard). Clicks
// that open/close a UI surface map to interface navigation; clicks on world
// content map to point-and-click inspection; hovers map to InspectObject, which
// is the standard's closest verb for "looked at without committing".
const JOWILDER_EVENT_TABLE = [
    /*  0 */ ["CHECKPOINT",          E.Segmentation.GlobalGameplaySegments.StartGlobalSegment],
    /*  1 */ ["STARTGAME",           E.Meta.SessionLifecycle.SessionStarted],
    /*  2 */ ["ENDGAME",             E.Meta.SessionLifecycle.SessionEnded],
    /*  3 */ ["NAVIGATE_CLICK",      E.PlayerAction.Navigation.EnterArea],
    /*  4 */ ["NOTEBOOK_CLICK",      E.PlayerAction.InterfaceStructuralNavigation.OpenInterface],
    /*  5 */ ["MAP_CLICK",           E.PlayerAction.Navigation.SetDestination],
    /*  6 */ ["NOTIFICATION_CLICK",  E.PlayerAction.PointAndClick.ActivateObject],
    /*  7 */ ["OBJECT_CLICK",        E.PlayerAction.PointAndClick.SelectObject],
    /*  8 */ ["OBSERVATION_CLICK",   E.PlayerAction.PointAndClick.InspectObject],
    /*  9 */ ["PERSON_CLICK",        E.NarrativeCommunication.Dialog.StartDialog],
    /* 10 */ ["CUTSCENE_CLICK",      E.NarrativeCommunication.Dialog.AdvanceDialog],
    /* 11 */ ["WILDCARD_CLICK",      E.PlayerAction.PointAndClick.ActivateObject],
    /* 12 */ ["NAVIGATE_HOVER",      E.PlayerAction.PointAndClick.InspectObject],
    /* 13 */ ["NOTEBOOK_HOVER",      E.PlayerAction.PointAndClick.InspectObject],
    /* 14 */ ["MAP_HOVER",           E.PlayerAction.PointAndClick.InspectObject],
    /* 15 */ ["NOTIFICATION_HOVER",  E.PlayerAction.PointAndClick.InspectObject],
    /* 16 */ ["OBJECT_HOVER",        E.PlayerAction.PointAndClick.InspectObject],
    /* 17 */ ["OBSERVATION_HOVER",   E.PlayerAction.PointAndClick.InspectObject],
    /* 18 */ ["PERSON_HOVER",        E.PlayerAction.PointAndClick.InspectObject],
    /* 19 */ ["CUTSCENE_HOVER",      E.PlayerAction.PointAndClick.InspectObject],
    /* 20 */ ["WILDCARD_HOVER",      E.PlayerAction.PointAndClick.InspectObject],
    /* 21 */ ["QUIZ",                E.NarrativeCommunication.Dialog.ChoicesDisplayed],
    /* 22 */ ["QUIZQUESTION",        E.NarrativeCommunication.Dialog.ChoiceSelected],
    /* 23 */ ["QUIZSTART",           E.NarrativeCommunication.Dialog.EnterDialog],
    /* 24 */ ["QUIZEND",             E.NarrativeCommunication.Dialog.ExitDialog]
];

// Built as { code -> { id, name } }, keeping the legacy numeric code reachable.
const JowilderEvents = Object.freeze(JOWILDER_EVENT_TABLE.reduce((acc, [name, id], code) => {
    acc[name] = Object.freeze({ id, name, code });
    return acc;
}, {}));

const JOWILDER_BY_CODE = Object.freeze(JOWILDER_EVENT_TABLE.map(([name, id], code) =>
    Object.freeze({ id, name, code })));

// Fail loudly rather than shipping `event_id: undefined`: a mistyped OGDEvents
// path silently yields undefined.
JOWILDER_BY_CODE.forEach((evt) => {
    if (typeof evt.id !== "number") {
        throw new Error("[jowilder] event " + evt.name + " (code " + evt.code + ") has no numeric event_id");
    }
});

// Drop-in replacement for the old `slog` constructor.
function slog(app_id, app_version) {
    const self = this;

    // --- study recruitment behaviour, preserved verbatim from simplelog.js ---
    // This is GAME behaviour, not logging: an invalid player_id redirects the
    // browser to the study page.
    const urlparams = new URLSearchParams(window.location.search);
    self.player_id = urlparams.get("player_id");
    if (self.player_id && !/^([a-zA-Z][0-9]{3})$/.test(self.player_id)) {
        window.location.replace(
            "https://fielddaylab.wisc.edu/studies/" + encodeURIComponent(String(app_id).toLowerCase()));
        self.player_id = null;
    }
    // ------------------------------------------------------------------------

    self.logger = new OGDLogger(String(app_id), String(app_version), LOG_VERSION);
    self.events = JowilderEvents;
    self.eventsByCode = JOWILDER_BY_CODE;

    // --- OGD 1.0 enrichment --------------------------------------------------
    // Jo Wilder is unusual in this batch: the single most valuable "where is the
    // player" signal, `room_fqid`, is ALREADY on every event inside
    // event_data_complex (get_log_data() puts it there). So the interesting
    // question is not what to add but where it belongs.
    //
    // DECISION: the room goes in game_segment, NOT game_state. The standard
    // names game_segment as the home for structural location, and jowilder's
    // game_segment currently carries only the notebook save-code level -- which
    // is progression, not place. game_state is for the state of the game at the
    // instant before the event, and a room id is not that.
    //
    // The room is stored SHORT: jowilder's fqids are ~40 characters and all
    // begin "tunic." (e.g. "tunic.historicalsociety.collection_flag"). The
    // prefix is constant across every event of every session, so it is stripped
    // -- 6 bytes per event for no information loss, and the full value remains
    // in event_data for anyone who wants it verbatim.
    self.segment = { level: null, room: null };

    // player_history: cumulative progress the player cannot see in-session.
    //   cp = checkpoints reached, q = quiz questions answered
    self.history = { cp: 0, q: 0 };

    // simplelog appended &player_id=... to the request URL; the package carries
    // the same value as the OGD user id. NOTE: the game's existing player_id URL
    // param IS the v1.0 `player_id` schema element -- it is fed straight through
    // via setUserId() rather than being duplicated into game_state.
    // setUserId's second argument becomes the `player_history` form field, and
    // it is sent whether or not a player_id is present.
    self.pushHistory = function () {
        self.logger.setUserId(self.player_id, self.history);
    };
    self.pushHistory();
    // ------------------------------------------------------------------------

    // Jo Wilder identifies events only by the numeric event_custom code.
    self.resolveEvent = function (data) {
        if (typeof data.event_custom === "number") {
            return self.eventsByCode[data.event_custom] || null;
        }
        if (typeof data.event_custom === "string" && self.events[data.event_custom]) {
            return self.events[data.event_custom];
        }
        return null;
    };

    self.log = function (data) {
        const evt = self.resolveEvent(data);
        if (!evt) {
            console.warn("[jowilder] unmapped log event, dropped:", data.event, data.event_custom);
            return;
        }

        // --- enrichment: read location out of the payload already in flight ---
        // The room is in event_data_complex on every event; lift it into
        // game_segment, where the standard puts structural location.
        let payload = null;
        if (typeof data.event_data_complex === "string") {
            try { payload = JSON.parse(data.event_data_complex); } catch (e) { payload = null; }
        } else if (data.event_data_complex && typeof data.event_data_complex === "object") {
            payload = data.event_data_complex;
        }
        if (payload && typeof payload.room_fqid === "string" && payload.room_fqid) {
            // every fqid is prefixed "tunic." -- constant, so not worth sending
            self.segment.room = payload.room_fqid.replace(/^tunic\./, "");
        }

        // send_log() sets level from the notebook save code, and it can legitimately
        // be null; only set a segment when there is a real value.
        if (data.level !== undefined && data.level !== null) {
            self.segment.level = data.level;
        }
        // game_segment is sent when EITHER the level or the room is known. The
        // original port only set it for a non-null level; a room-only event now
        // still reports where it happened.
        if (self.segment.level !== null || self.segment.room !== null) {
            self.logger.setGameSegment(self.segment);
        }

        // Preserve the exact payload the game assembled, minus the routing
        // fields the package now owns.
        const event_data = {};
        for (const k of Object.keys(data)) {
            if (k === "event" || k === "event_custom" || k === "level") continue;
            event_data[k] = data[k];
        }

        self.logger.logEvent(evt.id, evt.name, event_data);

        // advance the cumulative counters after the event
        if (evt.name === "CHECKPOINT") { self.history.cp++; self.pushHistory(); }
        if (evt.name === "QUIZQUESTION") { self.history.q++; self.pushHistory(); }
        // ---------------------------------------------------------------------
    };

    self.flush = function () {
        self.logger.flush();
    };
}

window.OGDLogger = OGDLogger;
window.OGDEvents = OGDEvents;
window.JowilderEvents = JowilderEvents;
window.slog = slog;
