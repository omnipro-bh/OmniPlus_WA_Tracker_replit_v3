/**
 * Display Label → workflow variable capture bridge.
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
  slugifyDisplayLabel,
} from "./capture";
import { resolveTemplate } from "./httpExecutor";
import { buildSandboxHost, captureSandboxText } from "./sandbox";
import { resolveButtonRoute, runFlow } from "./flowRunner";

function captureWarnings<T>(fn: () => T): { result: T; warnings: string[] } {
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: any[]) => {
    warnings.push(args.map((arg) => String(arg)).join(" "));
  };
  try {
    return { result: fn(), warnings };
  } finally {
    console.warn = originalWarn;
  }
}

test("slugifyDisplayLabel applies the Display Label rules and preserves case", () => {
  assert.equal(slugifyDisplayLabel("Dental Services"), "Dental_Services");
  assert.equal(slugifyDisplayLabel("Dental Time Slots"), "Dental_Time_Slots");
  assert.equal(slugifyDisplayLabel("Patient Name"), "Patient_Name");
  assert.equal(slugifyDisplayLabel("Visit Type"), "Visit_Type");
  assert.equal(slugifyDisplayLabel("  Provider  "), "Provider");
  assert.equal(
    slugifyDisplayLabel("Dental Doctors - Cleaning/Whitening"),
    "Dental_Doctors___Cleaning_Whitening"
  );
  assert.equal(slugifyDisplayLabel("Review & Confirm!"), "Review___Confirm");
  assert.equal(slugifyDisplayLabel("__Already_Slug__"), "Already_Slug");
  assert.equal(slugifyDisplayLabel("!!!"), "");
  assert.equal(slugifyDisplayLabel(""), "");
  assert.equal(slugifyDisplayLabel(undefined), "");
});

test("resolveCaptureVariableName uses only the node Display Label", () => {
  const node = {
    id: "pick_service",
    data: {
      type: "quickReply",
      label: "Dental Services",
      config: {
        // Legacy/config names must be ignored in favour of the Display Label.
        captureName: "service",
        captureSequenceName: "Booking Appointment",
        captureSettings: { variable: "legacy_name" },
        buttons: [{ id: "btn_1", title: "Cleaning and polishing", captureName: "provider" }],
      },
    },
  };

  assert.equal(resolveCaptureVariableName(node), "Dental_Services");

  // No node-id fallback and no configured sequence fallback.
  const unlabeled = {
    id: "btn_provider",
    data: {
      type: "quickReply",
      config: { captureName: "provider", captureSequenceName: "provider" },
    },
  };
  const unlabeledResult = captureWarnings(() => resolveCaptureVariableName(unlabeled));
  assert.equal(unlabeledResult.result, null);
  assert.equal(unlabeledResult.warnings.length, 1);
  assert.match(unlabeledResult.warnings[0], /empty Display Label/);

  // Whitespace-only label is treated as empty.
  const whitespace = captureWarnings(() =>
    resolveCaptureVariableName({ id: "blank", data: { label: "   " } })
  );
  assert.equal(whitespace.result, null);
  assert.match(whitespace.warnings[0], /empty Display Label/);

  // Labels with no usable characters are skipped and logged.
  const punctuation = captureWarnings(() =>
    resolveCaptureVariableName({ id: "punct", data: { label: "!!!" } })
  );
  assert.equal(punctuation.result, null);
  assert.match(punctuation.warnings[0], /no usable characters/);

  // Reserved context keys and names starting with a digit are rejected.
  const reserved = captureWarnings(() =>
    resolveCaptureVariableName({ id: "reserved", data: { label: "capturedClicks" } })
  );
  assert.equal(reserved.result, null);
  assert.match(reserved.warnings[0], /invalid or reserved/);

  const leadingDigit = captureWarnings(() =>
    resolveCaptureVariableName({ id: "digit", data: { label: "24 Hour" } })
  );
  assert.equal(leadingDigit.result, null);
  assert.match(leadingDigit.warnings[0], /invalid or reserved/);
});

test("applyButtonCapture stores clicked text under the Display Label without Capture Settings", () => {
  const definition = {
    nodes: [
      {
        id: "pick_service",
        data: {
          type: "quickReply",
          label: "Dental Services",
          config: {
            buttons: [
              { id: "svc_cleaning", title: "Cleaning and polishing" },
              { id: "svc_whitening", title: "Teeth whitening" },
            ],
          },
        },
      },
      {
        id: "review",
        data: { type: "message.text", label: "Review Booking", config: { text: "Review" } },
      },
    ],
    edges: [
      { source: "pick_service", sourceHandle: "svc_cleaning", target: "review" },
      { source: "pick_service", sourceHandle: "svc_whitening", target: "review" },
    ],
  };
  const route = resolveButtonRoute(definition, "svc_cleaning");
  assert.deepEqual(route, {
    kind: "node",
    nodeId: "review",
    sourceId: "pick_service",
    sourceHandle: "svc_cleaning",
  });

  const original = { existing: "kept" };
  const result = applyButtonCapture(original, definition, route, "svc_cleaning", {
    timestamp: "2026-12-22T08:00:00.000Z",
  });

  // No captureActive / isCaptureStart / isCaptureEnd anywhere in the fixture.
  assert.equal(result.variableName, "Dental_Services");
  assert.equal(result.context.Dental_Services, "Cleaning and polishing");
  assert.equal(result.context.existing, "kept");
  assert.equal(result.recordedClick, false);
  assert.equal(result.saveAction, false);
  assert.equal(result.context.capturedClicks, undefined);

  // Input context is not mutated.
  assert.equal(original.Dental_Services, undefined);
});

test("list row selection maps to the list node's Display Label", () => {
  const definition = {
    nodes: [
      {
        id: "pick_slot",
        data: {
          type: "listMessage",
          label: "Dental Time Slots",
          config: {
            sections: [
              {
                rows: [
                  { id: "DEN_time_en_morning", title: "Morning" },
                  { id: "DEN_time_en_evening", title: "Evening" },
                ],
              },
            ],
          },
        },
      },
      {
        id: "review",
        data: { type: "message.text", label: "Review Booking", config: { text: "Review" } },
      },
    ],
    edges: [
      { source: "pick_slot", sourceHandle: "DEN_time_en_morning", target: "review" },
      { source: "pick_slot", sourceHandle: "DEN_time_en_evening", target: "review" },
    ],
  };
  const route = resolveButtonRoute(definition, "DEN_time_en_morning");
  const result = applyButtonCapture({}, definition, route, "DEN_time_en_morning");
  assert.equal(result.variableName, "Dental_Time_Slots");
  assert.equal(result.context.Dental_Time_Slots, "Morning");

  // AI list rows (`listRows`) use the same Display Label rule.
  const aiDefinition = {
    nodes: [
      {
        id: "ai_pick",
        data: {
          type: "action.ai_agent",
          label: "Visit Type",
          config: {
            listRows: [{ id: "ai_row_new", title: "New booking" }],
          },
        },
      },
    ],
    edges: [],
  };
  const aiRoute = resolveButtonRoute(aiDefinition, "ai_row_new");
  const aiResult = applyButtonCapture({}, aiDefinition, aiRoute, "ai_row_new");
  assert.equal(aiResult.variableName, "Visit_Type");
  assert.equal(aiResult.context.Visit_Type, "New booking");
});

test("every click including Save maps its Display Label while Data Capture recording is preserved", () => {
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
          label: "Review Booking",
          config: {
            isCaptureEnd: true,
            captureSequenceName: "Booking Appointment",
            buttons: [{ id: "btn_save", title: "Save", captureName: "service" }],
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
        variableName: "Old_Service",
      },
    ],
  };
  const result = applyButtonCapture(original, definition, route, "btn_save", {
    title: "Save",
    timestamp: "2026-12-22T08:05:00.000Z",
  });

  assert.equal(result.variableName, "Review_Booking");
  assert.equal(result.context.Review_Booking, "Save");
  assert.equal(result.context.service, undefined); // legacy config alias ignored
  assert.equal(result.saveAction, true);
  assert.equal(result.recordedClick, true);
  assert.equal(result.context.capturedClicks.length, 2);
  assert.deepEqual(result.context.capturedClicks[1], {
    buttonId: "btn_save",
    buttonTitle: "Save",
    timestamp: "2026-12-22T08:05:00.000Z",
    nodeId: "end_capture",
    variableName: "Review_Booking",
  });
  assert.equal(original.capturedClicks.length, 1);
});

test("resolveTemplate checks primary context first, then optional fallbacks", () => {
  const primary = { Dental_Services: "Cleaning and polishing" };
  const fallback = { Dental_Services: "Dermatology", Provider: "Dr Fallback" };

  assert.equal(
    resolveTemplate("{{Dental_Services}} — {{Provider}}", primary, [fallback]),
    "Cleaning and polishing — Dr Fallback"
  );
  assert.equal(resolveTemplate("{{missing}}", primary, [fallback]), "");
});

test("capture template lookup resolves Display Label variables first and keeps legacy fallbacks", () => {
  const context = {
    Dental_Services: "Cleaning and polishing",
    Provider: "Dr. Bisher AboTouk",
    Visit_Type: "New booking",
    Day: "Thursday",
    Dental_Time_Slots: "Morning",
    Patient_Name: "Synthetic Patient",
    capturedClicks: [
      {
        buttonId: "svc_old",
        buttonTitle: "Dermatology",
        variableName: "Dental_Services",
        timestamp: "2026-12-22T08:00:00.000Z",
        nodeId: "pick_service",
      },
    ],
    bookingState: {
      customerName: "Synthetic Fallback Patient",
      staff: "Synthetic Fallback Provider",
      slotDate: "2026-12-24",
      startTime: "10:00",
      visitType: "Consultation",
    },
  };

  const fallback = buildCaptureFallbackContext(context);
  assert.equal(fallback.Dental_Services, "Dermatology");
  assert.equal(fallback.patient_name, "Synthetic Fallback Patient");
  assert.equal(fallback.provider, "Synthetic Fallback Provider");
  assert.equal(fallback.day, "2026-12-24");
  assert.equal(fallback.time, "10:00");
  assert.equal(fallback.visit_type, "Consultation");

  const rendered = resolveCaptureTemplate(
    "Patient: {{Patient_Name}}\nService: {{Dental_Services}}\nProvider: {{Provider}}\nVisit: {{Visit_Type}}\nDay: {{Day}}\nTime: {{Dental_Time_Slots}}",
    context
  );
  assert.equal(
    rendered,
    "Patient: Synthetic Patient\nService: Cleaning and polishing\nProvider: Dr. Bisher AboTouk\nVisit: New booking\nDay: Thursday\nTime: Morning"
  );

  // Legacy lowercase template variables still resolve through the fallback.
  const legacy = resolveCaptureTemplate(
    "Patient: {{patient_name}} / Provider: {{provider}} / Day: {{day}} / Time: {{time}} / Visit: {{visit_type}}",
    { ...context, capturedClicks: [] }
  );
  assert.equal(
    legacy,
    "Patient: Synthetic Fallback Patient / Provider: Synthetic Fallback Provider / Day: 2026-12-24 / Time: 10:00 / Visit: Consultation"
  );
});

test("captureSandboxText mirrors input.text replies under the input node Display Label", () => {
  const node = {
    id: "patient_name_input_en",
    data: {
      type: "input.text",
      label: "Patient Name",
      config: { variableName: "patient_name", prompt: "Please enter the patient's full name:" },
    },
  };
  const edges: any[] = [];

  const capture = captureSandboxText(node, "  Synthetic Patient  ", { existing: true }, edges);
  assert.equal(capture.kind, "advance");
  assert.equal(capture.nextContext.patient_name, "Synthetic Patient");
  assert.equal(capture.nextContext.Patient_Name, "Synthetic Patient");
  assert.equal(capture.nextContext.existing, true);

  // Empty Display Label: only the configured variableName is written, skip is logged.
  const unlabeledNode = {
    id: "input_unlabeled",
    data: { type: "input.text", config: { variableName: "patient_name" } },
  };
  const unlabeled = captureWarnings(() =>
    captureSandboxText(unlabeledNode, "Synthetic Patient", {}, edges)
  );
  assert.equal(unlabeled.result.kind, "advance");
  if (unlabeled.result.kind === "advance") {
    assert.equal(unlabeled.result.nextContext.patient_name, "Synthetic Patient");
    assert.equal(Object.keys(unlabeled.result.nextContext).length, 1);
  }
  assert.equal(unlabeled.warnings.length, 1);
  assert.match(unlabeled.warnings[0], /empty Display Label/);
});

test("sandbox flow renders Review Booking from Display Label variables", async () => {
  const definition = {
    nodes: [
      {
        id: "DEN_service_list_en",
        data: {
          type: "listMessage",
          label: "Dental Services",
          config: {
            bodyText: "Which dental service would you like to book?",
            buttonLabel: "Choose",
            sections: [
              {
                title: "Services",
                rows: [
                  { id: "DEN_srv_cleaning", title: "Cleaning and polishing", description: "" },
                ],
              },
            ],
          },
        },
      },
      {
        id: "DEN_docs_cleaning_en",
        data: {
          type: "listMessage",
          label: "Provider",
          config: {
            bodyText: "Please select a dentist for cleaning or whitening:",
            buttonLabel: "Choose",
            sections: [
              {
                title: "Dentists",
                rows: [{ id: "DEN_d_bisher_c", title: "Dr. Bisher AboTouk", description: "" }],
              },
            ],
          },
        },
      },
      {
        id: "DEN_visit_type_en",
        data: {
          type: "listMessage",
          label: "Visit Type",
          config: {
            bodyText: "Do you have a referral for this visit or would you like a new appointment?",
            buttonLabel: "Choose",
            sections: [
              {
                title: "Visit Type",
                rows: [{ id: "DEN_vt_new_en", title: "New booking", description: "" }],
              },
            ],
          },
        },
      },
      {
        id: "DEN_select_day_en",
        data: {
          type: "listMessage",
          label: "Day",
          config: {
            bodyText: "Please select your preferred day:",
            buttonLabel: "Choose",
            sections: [
              {
                title: "Days",
                rows: [{ id: "DEN_day_en_thu", title: "Thursday", description: "" }],
              },
            ],
          },
        },
      },
      {
        id: "DEN_select_time_en",
        data: {
          type: "listMessage",
          label: "Dental Time Slots",
          config: {
            bodyText: "Please select your preferred time:",
            buttonLabel: "Choose",
            sections: [
              {
                title: "Times",
                rows: [{ id: "DEN_time_en_morning", title: "Morning", description: "" }],
              },
            ],
          },
        },
      },
      {
        id: "patient_name_input_en",
        data: {
          type: "input.text",
          label: "Patient Name",
          config: {
            variableName: "patient_name",
            prompt: "Please enter the patient's full name:",
          },
        },
      },
      {
        id: "booking_review_en",
        data: {
          type: "quickReply",
          label: "Review Booking",
          config: {
            bodyText:
              "Review Booking\nPatient: {{Patient_Name}}\nService: {{Dental_Services}}\nProvider: {{Provider}}\nVisit: {{Visit_Type}}\nDay: {{Day}}\nTime: {{Dental_Time_Slots}}",
            buttons: [{ id: "btn_send_req_en", title: "Send request" }],
          },
        },
      },
    ],
    edges: [
      { source: "DEN_service_list_en", sourceHandle: "DEN_srv_cleaning", target: "DEN_docs_cleaning_en" },
      { source: "DEN_docs_cleaning_en", sourceHandle: "DEN_d_bisher_c", target: "DEN_visit_type_en" },
      { source: "DEN_visit_type_en", sourceHandle: "DEN_vt_new_en", target: "DEN_select_day_en" },
      { source: "DEN_select_day_en", sourceHandle: "DEN_day_en_thu", target: "DEN_select_time_en" },
      { source: "DEN_select_time_en", sourceHandle: "DEN_time_en_morning", target: "patient_name_input_en" },
      { source: "patient_name_input_en", target: "booking_review_en" },
    ],
  };

  const makeBundle = () =>
    buildSandboxHost({ httpMode: "mock", aiMode: "mock", userId: 0, definition });

  // Enter the first list node.
  const startHost = makeBundle().host;
  let result = await runFlow({
    definition,
    startNodeId: "DEN_service_list_en",
    context: {},
    host: startHost,
  });
  assert.equal(result.status, "awaiting_input");
  assert.equal(result.cursor, "DEN_service_list_en");
  let context = result.context;
  let cursor: string | null = result.cursor;

  // Click through the list nodes: each click captures under the source label.
  const clicks: Array<{
    optionId: string;
    targetNodeId: string;
    labelVar: string;
    value: string;
  }> = [
    {
      optionId: "DEN_srv_cleaning",
      targetNodeId: "DEN_docs_cleaning_en",
      labelVar: "Dental_Services",
      value: "Cleaning and polishing",
    },
    {
      optionId: "DEN_d_bisher_c",
      targetNodeId: "DEN_visit_type_en",
      labelVar: "Provider",
      value: "Dr. Bisher AboTouk",
    },
    {
      optionId: "DEN_vt_new_en",
      targetNodeId: "DEN_select_day_en",
      labelVar: "Visit_Type",
      value: "New booking",
    },
    {
      optionId: "DEN_day_en_thu",
      targetNodeId: "DEN_select_time_en",
      labelVar: "Day",
      value: "Thursday",
    },
    {
      optionId: "DEN_time_en_morning",
      targetNodeId: "patient_name_input_en",
      labelVar: "Dental_Time_Slots",
      value: "Morning",
    },
  ];

  for (const step of clicks) {
    const route = resolveButtonRoute(definition, step.optionId, cursor ?? undefined);
    assert.ok(route, `route for ${step.optionId}`);
    assert.equal(route.nodeId, step.targetNodeId);

    const capture = applyButtonCapture(context, definition, route, step.optionId, {
      timestamp: "2026-12-22T08:10:00.000Z",
    });
    assert.equal(capture.variableName, step.labelVar);
    assert.equal(capture.context[step.labelVar], step.value);
    assert.equal(capture.recordedClick, false);

    const host = makeBundle().host;
    result = await runFlow({
      definition,
      startNodeId: route.nodeId,
      context: capture.context,
      host,
    });
    assert.equal(result.status, "awaiting_input");
    assert.equal(result.cursor, step.targetNodeId);
    context = result.context;
    cursor = result.cursor;
  }

  // Typed reply on the input.text node mirrors into Patient_Name.
  const inputNode = definition.nodes.find((n) => n.id === "patient_name_input_en");
  const textCapture = captureSandboxText(
    inputNode,
    "Synthetic Patient",
    context,
    definition.edges
  );
  assert.equal(textCapture.kind, "advance");
  assert.equal(textCapture.nextContext.Patient_Name, "Synthetic Patient");
  assert.equal(textCapture.nextContext.patient_name, "Synthetic Patient");

  const reviewBundle = makeBundle();
  const reviewResult = await runFlow({
    definition,
    startNodeId: "booking_review_en",
    context: textCapture.nextContext,
    host: reviewBundle.host,
  });
  assert.equal(reviewResult.status, "awaiting_input");
  assert.equal(reviewResult.cursor, "booking_review_en");
  assert.equal(reviewResult.context.Dental_Services, "Cleaning and polishing");
  assert.equal(reviewResult.context.Provider, "Dr. Bisher AboTouk");
  assert.equal(reviewResult.context.Visit_Type, "New booking");
  assert.equal(reviewResult.context.Day, "Thursday");
  assert.equal(reviewResult.context.Dental_Time_Slots, "Morning");
  assert.equal(reviewResult.context.Patient_Name, "Synthetic Patient");

  const review = reviewBundle.messages.find(
    (message: any) => message.nodeId === "booking_review_en"
  );
  assert.ok(review, "Review Booking bubble should be emitted");
  assert.equal(review.text.includes("{{"), false);
  assert.equal(
    review.text,
    "Review Booking\nPatient: Synthetic Patient\nService: Cleaning and polishing\nProvider: Dr. Bisher AboTouk\nVisit: New booking\nDay: Thursday\nTime: Morning"
  );
});
