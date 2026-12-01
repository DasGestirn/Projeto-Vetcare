/// <reference path="../pb_data/types.d.ts" />

migrate((app) => {
  const medicalRecords = app.findCollectionByNameOrId('medical_records');

  medicalRecords.fields.add(new TextField({ name: 'diagnosis', max: 2000 }));
  medicalRecords.fields.add(new TextField({ name: 'procedures', max: 5000 }));

  app.save(medicalRecords);
}, (app) => {
  const medicalRecords = app.findCollectionByNameOrId('medical_records');

  medicalRecords.fields.removeByName('diagnosis');
  medicalRecords.fields.removeByName('procedures');

  app.save(medicalRecords);
});