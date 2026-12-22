/**
 * Capture Settings → workflow variable bridge.
 *
 * Synthetic-only tests: no database, no network, no live messages.
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  applyButtonCapture,
  buildCaptureFallbackContext,
  isCaptureSaveAction,
  resolveCaptureTemplate,
  resolveCaptureVariableName,
} from "./capture";
import { resolveTemplate } from "./httpExecutor";
import { buildSandboxHost } from "./sandbox";
import { resolveButtonRoute, runFlow } from "./flowRunner";

test("capture variable name uses option config before node config", () => {
  const node = {
    id: "pick",
    data: {
      type: "quickReply",
      config: {
        captureName: "service",
        buttons: [
          { id: "btn_provider", title: "Dr Test", captureName: "provider" },
        ],
      },
    },
  };

  assert.equal(resolveCaptureVariableName(node, "btn_provider"), "provider");
  assert.equal(resolveCaptureVariableName(node, "btn_other"), "service");
});

test("capture variable name supports nested capture settings and option maps", () => {
  const nested = {
    id: "pick",
    data: {
      type: "quickReply",
      config: {
        captureSettings: { variable: "visit_type" },
        buttons: [{ id: "btn_1", title: "Consultation" }],
      },
    },
  };
  assert.equal(resolveCaptureVariableName(nested, "btn_1"), "visit_type");

  const mapped = {
    id: "list",
    data: {
      type: "listMessage",
      config: {
        captureMapping: { row_day: "day" },
        sections: [{ rows: [{ id: "row_day", title: "Thursday" }] }],
      },
    },
  };
  assert.equal(resolveCaptureVariableName(mapped, "row_day"), "day");

  const settingsMap = {
    id: "list2",
    data: {
      type: "listMessage",
      config: {
        captureSettings: { options: { row_time: "time" } },
        listRows: [{ id: "row_time", title: "10:00" }],
      },
    },
  };
  assert.equal(resolveCaptureVariableName(settingsMap, "row_time"), "time");
});

test("capture variable name falls back to valid capture sequence names only", () => {
  const node = {
    id: "start",
    data: {
      type: "quickReply",
      config: { isCaptureStart: true, captureSequenceName: "service" },
      // node-level captureSequenceName is checked before the active context
    },
  };
  assert.equal(resolveCaptureVariableName(node, "btn_1"), "service");

  const humanNamed = {
    id: "start",
    data: {
      type: "quickReply",
      config: {
        isCaptureStart: true,
        captureSequenceName: "Booking Appointment",
      },
    },
  };
  assert.equal(resolveCaptureVariableName(humanNamed, "btn_1"), null);
  assert.equal(
    resolveCaptureVariableName(humanNamed, "btn_1", "provider"),
    "provider"
  );

  const unsafe = {
    id: "start",
    data: {
      type: "quickReply",
      config: { captureName: "__proto__", captureSequenceName: "capturedClicks" },
    },
  };
  assert.equal(resolveCaptureVariableName(unsafe, "btn_1"), null);
});

test("applyButtonCapture mirrors selection into context without mutating input", () => {
  const definition = {
    nodes: [
      {
        id: "pick_service",
        data: {
          type: "quickReply",
          config: {
            buttons: [
              { id: "svc_cardio", title: "Cardiology", captureName: "service" },
            ],
          },
        },
      },
      {
        id: "review",
        data: { type: "message.text", config: { text: "Review" } },
      },
    ],
    edges: [
      { source: "pick_service", sourceHandle: "svc_cardio", target: "review" },
    ],
  };
  const route = resolveButtonRoute(definition, "svc_cardio");
  assert.deepEqual(route, {
    kind: "node",
    nodeId: "review",
    sourceId: "pick_service",
    sourceHandle: "svc_cardio",
  });

  const originalClicks = [
    {
      buttonId: "svc_old",
      buttonTitle: "Old Service",
      timestamp: "2026-01-01T00:00:00.000Z",
      nodeId: "pick_service",
    },
  ];
  const original = {
    captureActive: true,
    captureSequenceName: "Booking Appointment",
    capturedClicks: originalClicks,
  };
  const result = applyButtonCapture(
    original,
    definition,
    route,
    "svc_cardio",
    { timestamp: "2026-12-22T08:00:00.000Z" }
  );

  assert.equal(result.variableName, "service");
  assert.equal(result.recordedClick, true);
  assert.equal(result.context.service, "Cardiology");
  assert.equal(result.context.captureActive, true);
  assert.equal(result.context.capturedClicks.length, 2);
  assert.equal(result.context.capturedClicks[0].buttonTitle, "Old Service");
  assert.deepEqual(result.context.capturedClicks[1], {
    buttonId: "svc_cardio",
    buttonTitle: "Cardiology",
    timestamp: "2026-12-22T08:00:00.000Z",
    nodeId: "pick_service",
    variableName: "service",
  });

  // Input objects/arrays are untouched.
  assert.equal(original.service, undefined);
  assert.equal(original.capturedClicks.length, 1);
  assert.equal(originalClicks.length, 1);
});

test("list row selection maps to configured capture variable", () => {
  const definition = {
    nodes: [
      {
        id: "pick_slot",
        data: {
          type: "listMessage",
          config: {
            sections: [
              {
                rows: [
                  { id: "row_day", title: "Thursday", captureName: "day" },
                ],
              },
            ],
          },
        },
      },
      {
        id: "review",
        data: { type: "message.text", config: { text: "Review {{day}}" } },
      },
    ],
    edges: [{ source: "pick_slot", sourceHandle: "row_day", target: "review" }],
  };
  const route = resolveButtonRoute(definition, "row_day");
  const result = applyButtonCapture({}, definition, route, "row_day");
  assert.equal(result.variableName, "day");
  assert.equal(result.context.day, "Thursday");
});

test("Save / حفظ records the click but never maps it to a workflow variable", () => {
  assert.equal(isCaptureSaveAction("Save"), true);
  assert.equal(isCaptureSaveAction(" save "), true);
  assert.equal(isCaptureSaveAction("حفظ"), true);
  assert.equal(isCaptureSaveAction("Save changes"), false);

  const definition = {
    nodes: [
      {
        id: "end_capture",
        data: {
          type: "quickReply",
          config: {
            buttons: [
              { id: "btn_save", title: "Save", captureName: "service" },
            ],
          },
        },
      },
    ],
    edges: [{ source: "end_capture", sourceHandle: "btn_save", target: "done" }],
  };
  const route = resolveButtonRoute(definition, "btn_save");
  const original = {
    captureActive: true,
    captureSequenceName: "Booking Appointment",
    capturedClicks: [
      {
        buttonId: "svc_cardio",
        buttonTitle: "Cardiology",
        timestamp: "2026-12-22T08:00:00.000Z",
        nodeId: "pick_service",
        variableName: "service",
      },
    ],
  };
  const result = applyButtonCapture(
    original,
    definition,
    route,
    "btn_save",
    { title: "Save", timestamp: "2026-12-22T08:05:00.000Z" }
  );

  assert.equal(result.variableName, null);
  assert.equal(result.saveAction, true);
  assert.equal(result.recordedClick, true);
  assert.equal(result.context.service, undefined);
  assert.equal(result.context.capturedClicks.length, 2);
  assert.equal(result.context.capturedClicks[1].buttonTitle, "Save");
  assert.equal(result.context.capturedClicks[1].variableName, undefined);
});

test("resolveTemplate checks primary context first, then optional fallbacks", () => {
  const primary = { service: "Cardiology" };
  const fallback = { service: "Dermatology", provider: "Dr Fallback" };

  assert.equal(
    resolveTemplate("{{service}} — {{provider}}", primary, [fallback]),
    "Cardiology — Dr Fallback"
  );
  assert.equal(resolveTemplate("{{missing}}", primary, [fallback]), "");
});

test("capture template fallback resolves captured clicks and booking state", () => {
  const context = {
    service: "Cardiology", // primary context must win
    capturedClicks: [
      {
        buttonId: "svc_old",
        buttonTitle: "Dermatology",
        variableName: "service",
        timestamp: "2026-12-22T08:00:00.000Z",
        nodeId: "pick_service",
      },
      {
        buttonId: "svc_other",
        buttonTitle: "Radiology",
        variableName: "service",
        timestamp: "2026-12-22T08:01:00.000Z",
        nodeId: "pick_service",
      },
    ],
    bookingState: {
      customerName: "Synthetic Patient",
      staff: "Synthetic Provider",
      slotDate: "2026-12-24",
      startTime: "10:00",
      visitType: "Consultation",
    },
  };

  const fallback = buildCaptureFallbackContext(context);
  assert.equal(fallback.service, "Radiology");
  assert.equal(fallback.patient_name, "Synthetic Patient");
  assert.equal(fallback.provider, "Synthetic Provider");
  assert.equal(fallback.day, "2026-12-24");
  assert.equal(fallback.time, "10:00");
  assert.equal(fallback.visit_type, "Consultation");

  const rendered = resolveCaptureTemplate(
    "Review Booking\nPatient: {{patient_name}}\nService: {{service}}\nProvider: {{provider}}\nVisit: {{visit_type}}\nDay: {{day}}\nTime: {{time}}",
    context
  );
  assert.equal(
    rendered,
    "Review Booking\nPatient: Synthetic Patient\nService: Cardiology\nProvider: Synthetic Provider\nVisit: Consultation\nDay: 2026-12-24\nTime: 10:00"
  );
});

test("sandbox flow maps a captured list selection into Review Booking template", async () => {
  const definition = {
    nodes: [
      {
        id: "start_list",
        data: {
          type: "listMessage",
          label: "Start",
          config: {
            bodyText: "Choose a service",
            buttonLabel: "Choose",
            isCaptureStart: true,
            captureSequenceName: "service",
            sections: [
              {
                title: "Services",
                rows: [
                  { id: "svc_cardio", title: "Cardiology", description: "Heart" },
                  { id: "svc_derm", title: "Dermatology", description: "Skin" },
                ],
              },
            ],
          },
        },
      },
      {
        id: "review_booking",
        data: {
          type: "message.text",
          label: "Review Booking",
          config: {
            text: "Review Booking\nPatient: {{patient_name}}\nService: {{service}}\nProvider: {{provider}}\nVisit: {{visit_type}}\nDay: {{day}}\nTime: {{time}}",
          },
        },
      },
    ],
    edges: [
      {
        source: "start_list",
        sourceHandle: "svc_cardio",
        target: "review_booking",
      },
      {
        source: "start_list",
        sourceHandle: "svc_derm",
        target: "review_booking",
      },
    ],
  };

  // Synthetic start tick: capture starts but no selection has been made yet.
  const startBundle = buildSandboxHost({
    httpMode: "mock",
    aiMode: "mock",
    userId: 0,
    definition,
  });
  const startResult = await runFlow({
    definition,
    startNodeId: "start_list",
    context: {
      patient_name: "Synthetic Patient",
      provider: "Synthetic Provider",
      visit_type: "Consultation",
      day: "2026-12-24",
      time: "10:00",
    },
    host: startBundle.host,
  });
  assert.equal(startResult.status, "awaiting_input");
  assert.equal(startResult.cursor, "start_list");
  assert.equal(startResult.context.captureActive, true);
  assert.equal(startResult.context.captureSequenceName, "service");
  assert.equal(startResult.context.service, undefined);

  // Synthetic button/list tick: the click mirrors into `service` before the
  // destination Review Booking node renders.
  const route = resolveButtonRoute(definition, "svc_cardio", startResult.cursor ?? undefined);
  assert.ok(route);
  const capture = applyButtonCapture(
    startResult.context,
    definition,
    route,
    "svc_cardio",
    { timestamp: "2026-12-22T08:10:00.000Z" }
  );
  assert.equal(capture.context.service, "Cardiology");
  assert.equal(capture.context.capturedClicks.length, 1);
  assert.equal(capture.context.capturedClicks[0].variableName, "service");

  const buttonBundle = buildSandboxHost({
    httpMode: "mock",
    aiMode: "mock",
    userId: 0,
    definition,
  });
  const buttonResult = await runFlow({
    definition,
    startNodeId: route!.nodeId,
    context: capture.context,
    host: buttonBundle.host,
  });

  assert.equal(buttonResult.status, "done");
  assert.equal(buttonResult.context.service, "Cardiology");

  const review = buttonBundle.messages.find(
    (message: any) => message.nodeId === "review_booking"
  );
  assert.ok(review, "Review Booking bubble should be emitted");
  assert.equal(review.text.includes("{{"), false);
  assert.match(review.text, /Patient: Synthetic Patient/);
  assert.match(review.text, /Service: Cardiology/);
  assert.match(review.text, /Provider: Synthetic Provider/);
  assert.match(review.text, /Visit: Consultation/);
  assert.match(review.text, /Day: 2026-12-24/);
  assert.match(review.text, /Time: 10:00/);
});
