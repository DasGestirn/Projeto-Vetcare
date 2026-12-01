/// <reference path="../pb_data/types.d.ts" />

// REQ 16 — Notificar Tutor.
// O autor é sempre o usuário autenticado que fez a requisição, nunca um valor enviado pelo cliente.
onRecordCreateRequest((event) => {
  event.record.set('sentBy', '');
  event.record.set('sentByName', '');
  if (event.auth && event.auth.collection().name === 'users') {
    event.record.set('sentBy', event.auth.id);
    event.record.set('sentByName', event.auth.getString('name'));
  }
  return event.next();
}, 'notifications');

// Roda depois das regras de acesso: deriva os dados da consulta ou da vacina e tenta o envio do e-mail.
// Só vale na criação; notificações não são alteradas depois de registradas.
onRecordValidate((event) => {
  if (event.record.isNew()) {
    const { clinicNow } = require(`${__hooks}/lib/clinicTime.js`);
    const notify = require(`${__hooks}/lib/notifyTutor.js`);
    if (notify.prepare(event.app, event.record, clinicNow())) notify.deliver(event.app, event.record);
    else event.record.set('status', 'Registrada'); // só o tipo inválido aparece como erro
  }
  return event.next();
}, 'notifications');
