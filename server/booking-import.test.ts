import test from 'node:test';
import assert from 'node:assert/strict';

import {
  GROUPED_IMPORT_CSV_SAMPLE,
  GROUPED_IMPORT_JSON_SAMPLE,
  findTimeSlotLabelDay,
  normalizeGroupedImport,
  normalizeImportMatchKey,
  parseDayOfWeek,
  parseGroupedImportCsv,
  parseGroupedImportFile,
  parseGroupedImportJson,
  resolveTimeSlotDay,
  resolveTimeSlotLabelDay,
  resolveTimeSlotLabelGroupTarget,
} from '../shared/booking-import';

test('JSON sample parses all five sections with expected counts', () => {
  const data = parseGroupedImportFile(GROUPED_IMPORT_JSON_SAMPLE, 'sample.json');
  assert.equal(data.serviceGroups.length, 2);
  assert.equal(data.services.length, 2);
  assert.equal(data.providers.length, 2);
  assert.equal(data.timeSlots.length, 2);
  assert.equal(data.timeSlotLabels.length, 2);
  assert.equal(data.serviceGroups[0].name, 'Ara_service');
  assert.equal(data.serviceGroups[0].description, 'Arabic services');
  assert.equal(data.serviceGroups[1].name, 'Eng_Service');
  assert.equal(data.services[0].name, 'General Medicine');
  assert.equal(data.services[0].description, 'Consultations');
  assert.equal(data.services[0].serviceGroup, 'Eng_Service');
  assert.equal(data.providers[0].service, 'General Medicine');
  assert.equal(data.providers[0].description, 'General practitioner');
  assert.equal(data.providers[1].description, 'Dental surgeon');
  assert.equal(data.timeSlots[0].day, 'Sunday');
  assert.equal(data.timeSlots[0].dayOfWeek, 0);
  assert.equal(data.timeSlots[1].day, 'السبت');
  assert.equal(data.timeSlots[1].dayOfWeek, 6);
  assert.equal(data.timeSlotLabels[0].name, 'الأحد');
  assert.equal(data.timeSlotLabels[0].day, 'Sunday');
  assert.equal(data.timeSlotLabels[0].serviceGroup, 'Eng_Service');
  assert.equal(data.timeSlotLabels[1].name, 'السبت');
  assert.equal(data.timeSlots[0].startTime, '08:00');
  assert.equal(data.timeSlots[0].endTime, '23:00');
  assert.equal(data.timeSlots[0].duration, 30);
  assert.equal(data.timeSlots[0].capacity, 1);
  assert.equal(data.timeSlots[0].provider, 'Dr. Abrar Haider');
});

test('minimal spec example without references normalizes', () => {
  const data = parseGroupedImportJson(JSON.stringify({
    services: [{ name: 'General Medicine', description: 'Consultations' }],
    providers: [{ name: 'Dr. Abrar Haider' }],
    timeSlots: [{ day: 'Sunday', startTime: '08:00', endTime: '23:00', duration: 30, capacity: 1 }],
  }));
  assert.equal(data.serviceGroups.length, 0);
  assert.equal(data.services.length, 1);
  assert.equal(data.providers.length, 1);
  assert.equal(data.timeSlots.length, 1);
  assert.equal(data.services[0].serviceGroup, undefined);
  assert.equal(data.providers[0].service, undefined);
  assert.equal(data.timeSlots[0].provider, undefined);
});

test('nested serviceGroups/services/providers/timeSlots flatten with parent references', () => {
  const data = normalizeGroupedImport({
    serviceGroups: [
      { name: 'Eng_Service' },
    ],
    services: [
      {
        name: 'General Medicine',
        providers: [
          {
            name: 'Dr. One',
            timeSlots: [{ day: 'Monday', start_time: '09:00', end_time: '12:00' }],
          },
        ],
      },
    ],
  });
  assert.equal(data.serviceGroups.length, 1);
  assert.equal(data.services[0].serviceGroup, undefined);
  assert.equal(data.providers.length, 1);
  assert.equal(data.providers[0].service, 'General Medicine');
  assert.equal(data.timeSlots.length, 1);
  assert.equal(data.timeSlots[0].provider, 'Dr. One');
  assert.equal(data.timeSlots[0].startTime, '09:00');
});

test('services nested inside a service group inherit the group name', () => {
  const data = normalizeGroupedImport({
    serviceGroups: [
      {
        name: 'Ara_service',
        services: [
          { name: 'General Medicine', providers: [{ name: 'Dr. One' }] },
        ],
      },
    ],
  });
  assert.equal(data.serviceGroups.length, 1);
  assert.equal(data.services.length, 1);
  assert.equal(data.services[0].serviceGroup, 'Ara_service');
  assert.equal(data.providers[0].service, 'General Medicine');
});

test('accepts snake_case keys and aliases', () => {
  const data = normalizeGroupedImport({
    services: [{ name: 'Med', desc: 'General' }],
    providers: [{ staff_name: 'Dr. Two', desc: 'Cardiologist', phone_number: '123', email_address: 'two@example.com', service_name: 'Med' }],
    time_slots: [{ day_of_week: '3', start: '10:00', to: '16:00', slot_duration: '45', max: 2, staff_name: 'Dr. Two' }],
  });
  assert.equal(data.services[0].description, 'General');
  assert.equal(data.providers[0].name, 'Dr. Two');
  assert.equal(data.providers[0].description, 'Cardiologist');
  assert.equal(data.providers[0].phone, '123');
  assert.equal(data.providers[0].service, 'Med');
  assert.equal(data.providers[0].email, 'two@example.com');
  assert.equal(data.timeSlots[0].day, '3');
  assert.equal(data.timeSlots[0].startTime, '10:00');
  assert.equal(data.timeSlots[0].endTime, '16:00');
  assert.equal(data.timeSlots[0].duration, '45');
  assert.equal(data.timeSlots[0].provider, 'Dr. Two');
});

test('rejects non-object JSON and non-array sections', () => {
  assert.throws(() => normalizeGroupedImport([]), /JSON object/);
  assert.throws(() => normalizeGroupedImport('nope'), /JSON object/);
  assert.throws(() => normalizeGroupedImport({ services: 'nope' }), /must be an array/);
  assert.throws(() => normalizeGroupedImport({ serviceGroups: 'nope' }), /must be an array/);
  assert.throws(
    () => normalizeGroupedImport({ services: [], providers: [{ name: 'A' }], timeSlots: {} }),
    /must be an array/
  );
});

test('invalid JSON and blank files throw friendly errors', () => {
  assert.throws(() => parseGroupedImportFile('', 'file.json'), /empty/);
  assert.throws(() => parseGroupedImportFile('   ', 'file.csv'), /empty/);
  assert.throws(() => parseGroupedImportFile('{ invalid', 'file.json'), /Invalid JSON/);
});

test('CSV sample with type column parses all five sections', () => {
  const data = parseGroupedImportFile(GROUPED_IMPORT_CSV_SAMPLE, 'sample.csv');
  assert.equal(data.serviceGroups.length, 2);
  assert.equal(data.serviceGroups[0].name, 'Ara_service');
  assert.equal(data.serviceGroups[0].description, 'Arabic services');
  assert.equal(data.services.length, 2);
  assert.equal(data.services[0].name, 'General Medicine');
  assert.equal(data.services[0].serviceGroup, 'Eng_Service');
  assert.equal(data.providers.length, 2);
  assert.equal(data.providers[0].name, 'Dr. Abrar Haider');
  assert.equal(data.providers[0].description, 'General practitioner');
  assert.equal(data.providers[0].service, 'General Medicine');
  assert.equal(data.providers[1].description, 'Dental surgeon');
  assert.equal(data.timeSlotLabels.length, 2);
  assert.equal(data.timeSlotLabels[0].name, 'الأحد');
  assert.equal(data.timeSlotLabels[0].day, 'Sunday');
  assert.equal(data.timeSlotLabels[0].serviceGroup, 'Eng_Service');
  assert.equal(data.timeSlotLabels[1].name, 'السبت');
  assert.equal(data.timeSlotLabels[1].day, 'Saturday');
  assert.equal(data.timeSlotLabels[1].serviceGroup, 'Eng_Service');
  assert.equal(data.timeSlots.length, 2);
  assert.equal(data.timeSlots[0].provider, 'Dr. Abrar Haider');
  assert.equal(data.timeSlots[0].day, 'Sunday');
  assert.equal(data.timeSlots[0].dayOfWeek, 0);
  assert.equal(data.timeSlots[1].provider, 'Dr. Sara Ali');
  assert.equal(data.timeSlots[1].day, 'السبت');
  assert.equal(data.timeSlots[1].dayOfWeek, 6);
  assert.equal(data.timeSlots[0].startTime, '08:00');
  assert.equal(data.timeSlots[0].endTime, '23:00');
  assert.equal(data.timeSlots[0].duration, '30');
  assert.equal(data.timeSlots[0].capacity, '1');
});

test('flat CSV handles quoting, BOM, CRLF and header aliases', () => {
  const csv = [
    'Section,Name,service_name,Description,Phone Number,E-mail,Day Of Week,Start Time,End Time,Slot Duration,Max,Provider Name,Service Group',
    'serviceGroup,Ara_service,,,,,,,,,,,',
    'service,Cardiology,,Heart care,,,,,,,,,Ara_service',
    'provider,Dr. A,Cardiology,,555,a@example.com,,,,,,,',
    'slot,,,,,,Monday,09:00,17:00,45,2,Dr. A,',
  ].join('\r\n');
  const data = parseGroupedImportCsv('\uFEFF' + csv);
  assert.equal(data.serviceGroups.length, 1);
  assert.equal(data.serviceGroups[0].name, 'Ara_service');
  assert.equal(data.services.length, 1);
  assert.equal(data.services[0].name, 'Cardiology');
  assert.equal(data.services[0].description, 'Heart care');
  assert.equal(data.services[0].serviceGroup, 'Ara_service');
  assert.equal(data.providers[0].name, 'Dr. A');
  assert.equal(data.providers[0].service, 'Cardiology');
  assert.equal(data.providers[0].phone, '555');
  assert.equal(data.providers[0].email, 'a@example.com');
  assert.equal(data.timeSlots[0].provider, 'Dr. A');
  assert.equal(data.timeSlots[0].day, 'Monday');
  assert.equal(data.timeSlots[0].duration, '45');
  assert.equal(data.timeSlots[0].capacity, '2');
});

test('quoted CSV values with commas are preserved', () => {
  const csv = [
    'type,name,description,serviceGroup',
    'serviceGroup,Eng_Service,English services,',
    'service,"General Medicine","Consultations, follow-ups",Eng_Service',
  ].join('\n');
  const data = parseGroupedImportCsv(csv);
  assert.equal(data.serviceGroups.length, 1);
  assert.equal(data.services[0].name, 'General Medicine');
  assert.equal(data.services[0].description, 'Consultations, follow-ups');
  assert.equal(data.services[0].serviceGroup, 'Eng_Service');
});

test('section-block CSV parses per-section headers', () => {
  const csv = [
    '[serviceGroups]',
    'name,description',
    'Eng_Service,English services',
    '',
    '[services]',
    'name,description,serviceGroup',
    'General Medicine,Consultations,Eng_Service',
    '',
    '[providers]',
    'name,email,service',
    'Dr. Abrar Haider,abrar@example.com,General Medicine',
    '',
    '[timeSlots]',
    'day,startTime,endTime,duration,capacity,provider',
    'Sunday,08:00,23:00,30,1,Dr. Abrar Haider',
  ].join('\n');
  const data = parseGroupedImportCsv(csv);
  assert.equal(data.serviceGroups.length, 1);
  assert.equal(data.serviceGroups[0].name, 'Eng_Service');
  assert.equal(data.services.length, 1);
  assert.equal(data.services[0].serviceGroup, 'Eng_Service');
  assert.equal(data.providers.length, 1);
  assert.equal(data.providers[0].service, 'General Medicine');
  assert.equal(data.timeSlots.length, 1);
  assert.equal(data.timeSlots[0].provider, 'Dr. Abrar Haider');
  assert.equal(data.timeSlots[0].day, 'Sunday');
});

test('CSV timeSlotLabel rows map custom labels and timeSlot rows accept either form', () => {
  const csv = [
    'type,name,description,serviceGroup,phone,email,service,provider,day,startTime,endTime,duration,capacity',
    'serviceGroup,Ara_service,Arabic services,,,,,,,,,,',
    'service,General Medicine,Consultations,Ara_service,,,,,,,,,',
    'provider,Dr. One,,,123,one@example.com,General Medicine,,,,,,',
    'timeSlotLabel,السبت,,Ara_service,,,,,Saturday,,,,',
    'timeSlotLabel,الأحد,,Ara_service,,,,,Sunday,,,,',
    'timeSlot,,,,,,,Dr. One,السبت,09:00,17:00,30,1',
    'timeSlot,,,,,,,Dr. One,Sunday,10:00,18:00,45,2',
  ].join('\n');
  const data = parseGroupedImportCsv(csv);
  assert.equal(data.timeSlotLabels.length, 2);
  assert.deepEqual(data.timeSlotLabels[0], {
    name: 'السبت',
    day: 'Saturday',
    serviceGroup: 'Ara_service',
  });
  assert.equal(data.timeSlots.length, 2);
  assert.equal(data.timeSlots[0].day, 'السبت');
  assert.equal(data.timeSlots[0].dayOfWeek, 6);
  assert.equal(data.timeSlots[0].startTime, '09:00');
  assert.equal(data.timeSlots[1].day, 'Sunday');
  assert.equal(data.timeSlots[1].dayOfWeek, 0);
  assert.equal(data.timeSlots[1].duration, '45');
});

test('section-block CSV supports [timeSlotLabels] and custom label lookup', () => {
  const csv = [
    '[serviceGroups]',
    'name,description',
    'Ara_service,Arabic services',
    '[services]',
    'name,serviceGroup',
    'General Medicine,Ara_service',
    '[providers]',
    'name,service',
    'Dr. One,General Medicine',
    '[timeSlotLabels]',
    'name,day,serviceGroup',
    'السبت,Saturday,Ara_service',
    '[timeSlots]',
    'day,startTime,endTime,duration,capacity,provider',
    'السبت,09:00,17:00,30,1,Dr. One',
  ].join('\n');
  const data = parseGroupedImportCsv(csv);
  assert.equal(data.timeSlotLabels.length, 1);
  assert.equal(data.timeSlotLabels[0].name, 'السبت');
  assert.equal(data.timeSlotLabels[0].day, 'Saturday');
  assert.equal(data.timeSlotLabels[0].serviceGroup, 'Ara_service');
  assert.equal(data.timeSlots.length, 1);
  assert.equal(data.timeSlots[0].dayOfWeek, 6);
});

test('JSON timeSlotLabels support aliases and nested group labels', () => {
  const data = normalizeGroupedImport({
    serviceGroups: [{ name: 'Ara_service', timeSlotLabels: [{ name: 'السبت', day: 'Saturday' }] }],
    time_slot_labels: [{ label: 'الأحد', weekday: 'Sunday', group_name: 'Ara_service' }],
    timeSlots: [
      { day: 'السبت', start: '09:00', to: '17:00', provider: 'Dr. One' },
      { day: 'Monday', start: '10:00', to: '18:00', provider: 'Dr. One' },
    ],
  });
  assert.equal(data.timeSlotLabels.length, 2);
  assert.equal(data.timeSlotLabels[0].serviceGroup, 'Ara_service');
  assert.equal(data.timeSlotLabels[1].name, 'الأحد');
  assert.equal(data.timeSlotLabels[1].day, 'Sunday');
  assert.equal(data.timeSlotLabels[1].serviceGroup, 'Ara_service');
  assert.equal(data.timeSlots[0].dayOfWeek, 6);
  assert.equal(data.timeSlots[1].dayOfWeek, 1);
});

test('resolveTimeSlotDay and findTimeSlotLabelDay handle custom labels', () => {
  const labels = [{ name: 'السبت', day: 'Saturday', serviceGroup: 'Ara_service' }];
  assert.equal(resolveTimeSlotDay('السبت', labels), 6);
  assert.equal(resolveTimeSlotDay('Saturday', labels), 6);
  assert.equal(resolveTimeSlotDay('Funday', labels), null);
  assert.equal(findTimeSlotLabelDay('السبت', ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'السبت']), 6);
  assert.equal(findTimeSlotLabelDay('Monday', ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']), 1);
  assert.equal(findTimeSlotLabelDay('Funday', ['Sunday']), null);
});

test('flat CSV without type column or section headers throws', () => {
  const csv = 'name,description\nGeneral Medicine,Consultations';
  assert.throws(() => parseGroupedImportCsv(csv), /type/i);
});

test('flat CSV with unknown type value throws with row number', () => {
  const csv = 'type,name\nservice,Med\nbogus,Thing';
  assert.throws(() => parseGroupedImportCsv(csv), /Row 3: Unknown type "bogus"/);
});

test('parseDayOfWeek handles English, Arabic, numeric, and invalid values', () => {
  assert.equal(parseDayOfWeek('Sunday'), 0);
  assert.equal(parseDayOfWeek('monday'), 1);
  assert.equal(parseDayOfWeek('sat'), 6);
  assert.equal(parseDayOfWeek('الثلاثاء'), 2);
  assert.equal(parseDayOfWeek('3'), 3);
  assert.equal(parseDayOfWeek(4), 4);
  assert.equal(parseDayOfWeek(0), 0);
  assert.equal(parseDayOfWeek('Funday'), null);
  assert.equal(parseDayOfWeek('7'), null);
  assert.equal(parseDayOfWeek(-1), null);
  assert.equal(parseDayOfWeek(''), null);
  assert.equal(parseDayOfWeek(undefined), null);
});

test('parseGroupedImportFile detects section-block CSV that starts with a bracket', () => {
  const csv = [
    '[timeSlotLabels]',
    'name,day,serviceGroup',
    'السبت,Saturday,الأقسام العربية',
    'الأحد,Sunday,الأقسام العربية',
    '[timeSlots]',
    'day,startTime,endTime,duration,capacity,provider',
    'السبت,09:00,17:00,30,1,Dr. One',
  ].join('\n');
  for (const filename of ['labels.csv', 'labels.txt', undefined]) {
    const data = parseGroupedImportFile(csv, filename);
    assert.equal(data.timeSlotLabels.length, 2);
    assert.equal(data.timeSlotLabels[0].name, 'السبت');
    assert.equal(data.timeSlotLabels[0].day, 'Saturday');
    assert.equal(data.timeSlotLabels[0].serviceGroup, 'الأقسام العربية');
    assert.equal(data.timeSlots.length, 1);
    assert.equal(data.timeSlots[0].dayOfWeek, 6);
  }
});

test('section-block CSV supports bracket headers with trailing colon and # marker', () => {
  const csv = [
    '# [serviceGroups]:',
    'Service Group Name,Description',
    'Ara_service,Arabic services',
    '# [timeSlotLabels]:',
    'Label Name,Day Name,Service Group Name',
    'السبت,Saturday,Ara_service',
  ].join('\n');
  const data = parseGroupedImportFile(csv, 'import.csv');
  assert.equal(data.serviceGroups.length, 1);
  assert.equal(data.serviceGroups[0].name, 'Ara_service');
  assert.equal(data.timeSlotLabels.length, 1);
  assert.equal(data.timeSlotLabels[0].name, 'السبت');
  assert.equal(data.timeSlotLabels[0].day, 'Saturday');
  assert.equal(data.timeSlotLabels[0].serviceGroup, 'Ara_service');
});

test('flat CSV timeSlotLabel rows parse through parseGroupedImportFile with header aliases', () => {
  const csv = [
    'Record Type,Service Group Name,Label Name,Day Name,Provider Name,Start Time,End Time,Slot Duration,Max Capacity',
    'timeSlotLabel,الأقسام العربية,السبت,Saturday,,,,,',
    'timeSlotLabel,الأقسام العربية,الاحد,Sunday,,,,,',
    'timeSlot,,,,Dr. One,09:00,17:00,30,1',
  ].join('\n');
  for (const filename of ['labels.csv', undefined]) {
    const data = parseGroupedImportFile(csv, filename);
    assert.equal(data.timeSlotLabels.length, 2);
    assert.equal(data.timeSlotLabels[0].serviceGroup, 'الأقسام العربية');
    assert.equal(data.timeSlotLabels[0].name, 'السبت');
    assert.equal(data.timeSlotLabels[0].day, 'Saturday');
    assert.equal(data.timeSlotLabels[1].name, 'الاحد');
    assert.equal(data.timeSlotLabels[1].day, 'Sunday');
    assert.equal(data.timeSlots.length, 1);
    assert.equal(data.timeSlots[0].startTime, '09:00');
    assert.equal(data.timeSlots[0].endTime, '17:00');
    assert.equal(data.timeSlots[0].duration, '30');
    assert.equal(data.timeSlots[0].capacity, '1');
  }
});

test('parseDayOfWeek handles Arabic spelling variants, prefixes, diacritics, invisibles, and digits', () => {
  assert.equal(parseDayOfWeek('الاحد'), 0);
  assert.equal(parseDayOfWeek('الإثنين'), 1);
  assert.equal(parseDayOfWeek('الاربعاء'), 3);
  assert.equal(parseDayOfWeek('يوم الأحد'), 0);
  assert.equal(parseDayOfWeek('يوم الاربعاء'), 3);
  assert.equal(parseDayOfWeek('السَّبْت'), 6);
  assert.equal(parseDayOfWeek(' السبت\u200F\u00A0'), 6);
  assert.equal(parseDayOfWeek('السبـــت'), 6);
  assert.equal(parseDayOfWeek('٣'), 3);
  assert.equal(parseDayOfWeek('٦'), 6);
  assert.equal(parseDayOfWeek('\u200Eالجمعة\u200E'), 5);
});

test('normalizeImportMatchKey matches visually identical group names', () => {
  const stored = normalizeImportMatchKey('الأقسام العربية');
  assert.equal(normalizeImportMatchKey('  الأقسام\u200F العربية\u00A0'), stored);
  assert.equal(normalizeImportMatchKey('\uFEFFالأقسام   العربية'), stored);
  assert.equal(normalizeImportMatchKey('الأقسام\u200B العربية'), stored);
  assert.equal(normalizeImportMatchKey('الأقـــسام العربية'), stored);
  assert.notEqual(normalizeImportMatchKey('English Departments'), stored);
});

test('label lookups normalize invisible characters and custom label aliases', () => {
  const labels = [{ name: 'السبت', day: 'Saturday', serviceGroup: 'الأقسام العربية' }];
  assert.equal(resolveTimeSlotDay(' السبت\u200F ', labels), 6);
  assert.equal(findTimeSlotLabelDay('السبت\u00A0', ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'السبت']), 6);

  const data = normalizeGroupedImport({
    timeSlotLabels: [
      { label_name: 'الاحد', day_name: 'Sunday', service_group_name: 'الأقسام العربية' },
    ],
    serviceGroups: [{ service_group_name: 'الأقسام العربية' }],
  });
  assert.equal(data.serviceGroups[0].name, 'الأقسام العربية');
  assert.equal(data.timeSlotLabels[0].name, 'الاحد');
  assert.equal(data.timeSlotLabels[0].day, 'Sunday');
  assert.equal(data.timeSlotLabels[0].serviceGroup, 'الأقسام العربية');
});

test('label group resolution uses row serviceGroup first, then the single imported group', () => {
  assert.deepEqual(
    resolveTimeSlotLabelGroupTarget({
      rowGroupName: '  Arabic Clinic ',
      importedGroupNames: ['Arabic Clinic', 'Other'],
      hasSelectedGroup: true,
      existingGroupCount: 4,
    }),
    { kind: 'row', groupName: 'Arabic Clinic' },
  );

  // Fresh 4-level import with labels lacking serviceGroup and no selected group:
  assert.deepEqual(
    resolveTimeSlotLabelGroupTarget({
      importedGroupNames: ['الأقسام العربية'],
      hasSelectedGroup: false,
      existingGroupCount: 9,
    }),
    { kind: 'imported', groupName: 'الأقسام العربية' },
  );

  // Single imported group wins over an unrelated selected group so labels are
  // not written to the wrong Service Group.
  assert.deepEqual(
    resolveTimeSlotLabelGroupTarget({
      importedGroupNames: ['الأقسام العربية'],
      hasSelectedGroup: true,
      existingGroupCount: 9,
    }),
    { kind: 'imported', groupName: 'الأقسام العربية' },
  );
});

test('label group resolution falls back to selected group, then only existing group', () => {
  // Labels-only file (no groups mentioned) with an explicit selection:
  assert.deepEqual(
    resolveTimeSlotLabelGroupTarget({
      importedGroupNames: [],
      hasSelectedGroup: true,
      existingGroupCount: 3,
    }),
    { kind: 'selected' },
  );

  // Labels-only file for a user with exactly one existing group:
  assert.deepEqual(
    resolveTimeSlotLabelGroupTarget({
      importedGroupNames: [],
      hasSelectedGroup: false,
      existingGroupCount: 1,
    }),
    { kind: 'onlyExisting' },
  );

  // Multiple imported groups with a selected group stays backwards compatible:
  assert.deepEqual(
    resolveTimeSlotLabelGroupTarget({
      importedGroupNames: ['Group A', 'Group B'],
      hasSelectedGroup: true,
      existingGroupCount: 3,
    }),
    { kind: 'selected' },
  );
});

test('label group resolution rejects ambiguous imports with guidance', () => {
  const multiImported = resolveTimeSlotLabelGroupTarget({
    importedGroupNames: ['Group A', 'Group B'],
    hasSelectedGroup: false,
    existingGroupCount: 3,
  });
  assert.equal(multiImported.kind, 'error');
  assert.match((multiImported as { message: string }).message, /multiple service groups are imported/);

  const multiExisting = resolveTimeSlotLabelGroupTarget({
    importedGroupNames: [],
    hasSelectedGroup: false,
    existingGroupCount: 3,
  });
  assert.equal(multiExisting.kind, 'error');
  assert.match((multiExisting as { message: string }).message, /multiple Service Groups exist/);

  const noGroup = resolveTimeSlotLabelGroupTarget({
    importedGroupNames: [],
    hasSelectedGroup: false,
    existingGroupCount: 0,
  });
  assert.equal(noGroup.kind, 'error');
  assert.match((noGroup as { message: string }).message, /Service group is required/);
});

test('timeSlotLabel day falls back to the label name when day is missing', () => {
  assert.equal(resolveTimeSlotLabelDay({ name: 'السبت' }), 6);
  assert.equal(resolveTimeSlotLabelDay({ name: 'الأحد' }), 0);
  assert.equal(resolveTimeSlotLabelDay({ name: 'الاربعاء' }), 3);
  assert.equal(resolveTimeSlotLabelDay({ name: 'السبت', day: '' }), 6);
  assert.equal(resolveTimeSlotLabelDay({ name: 'السبت', day: 'Monday' }), 1);
  assert.equal(resolveTimeSlotLabelDay({ name: 'بدون يوم' }), null);
  assert.equal(resolveTimeSlotLabelDay({ name: 'السبت', day: 'not-a-day' }), 6);
});

test('day parsing tolerates surrounding punctuation and brackets', () => {
  assert.equal(parseDayOfWeek('(Sunday)'), 0);
  assert.equal(parseDayOfWeek('[Saturday]'), 6);
  assert.equal(parseDayOfWeek('السبت.'), 6);
  assert.equal(parseDayOfWeek(' الاثنين، '), 1);
  assert.equal(parseDayOfWeek('Sunday!'), 0);
});

test('label rows without a day parse and resolve time-slot days by Arabic name', () => {
  const data = normalizeGroupedImport({
    serviceGroups: [{ name: 'QA Arabic Group' }],
    timeSlotLabels: [{ name: 'السبت' }, { name: 'الأحد' }],
    timeSlots: [
      { day: 'السبت', startTime: '08:00', endTime: '12:00', provider: 'QA Provider' },
      { day: 'الأحد', startTime: '08:00', endTime: '12:00', provider: 'QA Provider' },
    ],
  });
  assert.equal(data.timeSlotLabels.length, 2);
  assert.equal(data.timeSlotLabels[0].day, '');
  assert.equal(data.timeSlotLabels[0].name, 'السبت');
  assert.equal(data.timeSlots[0].dayOfWeek, 6);
  assert.equal(data.timeSlots[1].dayOfWeek, 0);
});

test('section-block CSV timeSlotLabels without a day column parses with Arabic names', () => {
  const csv = [
    '[serviceGroups]',
    'name',
    'QA Arabic Group',
    '',
    '[timeSlotLabels]',
    'name',
    'السبت',
    'الأحد',
  ].join('\n');
  const data = parseGroupedImportFile(csv, 'labels-only.csv');
  assert.equal(data.serviceGroups.length, 1);
  assert.equal(data.timeSlotLabels.length, 2);
  assert.equal(data.timeSlotLabels[0].name, 'السبت');
  assert.equal(data.timeSlotLabels[0].day, '');
  assert.equal(resolveTimeSlotLabelDay(data.timeSlotLabels[0]), 6);
  assert.equal(resolveTimeSlotLabelDay(data.timeSlotLabels[1]), 0);
});
