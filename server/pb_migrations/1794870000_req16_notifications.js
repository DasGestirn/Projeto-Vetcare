/// <reference path="../pb_data/types.d.ts" />

// REQ 16 — Notificar Tutor.
// Cria a coleção `notifications`, o registro de cada lembrete enviado ao tutor sobre uma consulta
// agendada ou sobre a próxima dose de uma vacina. O cliente informa só o tipo, a consulta ou vacina de
// origem e o texto; tutor, animal, data de referência, e-mail de destino, autor e situação do envio são
// preenchidos pelo backend (pb_hooks/lib/notifyTutor.js).
// RBAC (docs/RBAC.md, "Notificar tutor"): administração e recepção executam; o veterinário não acessa.
// Notificações não são editadas nem excluídas: formam o histórico de contatos com o tutor.
migrate((app) => {
  const staff = "(@request.auth.role = 'administracao' || @request.auth.role = 'recepcao')";
  const relation = (name, collection, required = false) => ({
    type: 'relation', name, required, collectionId: app.findCollectionByNameOrId(collection).id,
    maxSelect: 1, cascadeDelete: false,
  });

  const notifications = new Collection({
    type: 'base',
    name: 'notifications',
    fields: [
      { type: 'select', name: 'kind', required: true, maxSelect: 1, values: ['Consulta', 'Vacinação'] },
      relation('appointment', 'appointments'),
      relation('vaccination', 'vaccinations'),
      relation('tutor', 'tutors', true),
      relation('animal', 'animals', true),
      { type: 'text', name: 'referenceDate', required: true, max: 10, pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
      { type: 'email', name: 'recipientEmail' },
      { type: 'text', name: 'message', required: true, max: 2000 },
      { type: 'select', name: 'status', required: true, maxSelect: 1, values: ['Enviada', 'Registrada', 'Falha'] },
      // Opcional: a exclusão de um usuário não apaga o histórico; o nome do autor fica em sentByName.
      relation('sentBy', 'users'),
      { type: 'text', name: 'sentByName', max: 200 },
      { type: 'autodate', name: 'created', onCreate: true },
      { type: 'autodate', name: 'updated', onCreate: true, onUpdate: true },
    ],
    listRule: staff,
    viewRule: staff,
    createRule: staff,
    updateRule: null,
    deleteRule: null,
    indexes: [
      'CREATE INDEX idx_notifications_created ON notifications (created)',
      'CREATE INDEX idx_notifications_appointment ON notifications (appointment)',
      'CREATE INDEX idx_notifications_vaccination ON notifications (vaccination)',
    ],
  });
  app.save(notifications);
}, (app) => {
  app.delete(app.findCollectionByNameOrId('notifications'));
});
