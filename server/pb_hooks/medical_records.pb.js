onRecordValidate((event) => {
  const record = event.record;
  record.set('title', record.getString('title').trim().replace(/\s+/g, ' '));
  record.set('diagnosis', record.getString('diagnosis').replace(/[^\S\r\n]+/g, ' ').trim());
  record.set('procedures', record.getString('procedures').replace(/[^\S\r\n]+/g, ' ').trim());
  record.set('notes', record.getString('notes').replace(/[^\S\r\n]+/g, ' ').trim());
  return event.next();
}, 'medical_records');