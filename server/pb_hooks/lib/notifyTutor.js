// REQ 16 — Preparação e envio das notificações ao tutor.
// O backend deriva da consulta ou da vacina de origem o animal, o tutor, a data de referência e o
// e-mail de destino, de modo que o cliente não consiga notificar outro tutor nem forjar a situação.

function find(app, collection, id) {
  if (!id) return null;
  try {
    return app.findRecordById(collection, id);
  } catch (_) {
    return null;
  }
}

// Valida a origem do lembrete e preenche os campos derivados. Lança BadRequestError com o campo inválido.
function prepare(app, record, now) {
  const kind = record.getString('kind');
  const errors = {};
  let animalId = '';
  let tutorId = '';
  let referenceDate = '';

  record.set('message', record.getString('message').trim());

  if (kind === 'Consulta') {
    record.set('vaccination', '');
    const appointment = find(app, 'appointments', record.getString('appointment'));
    if (!appointment) {
      errors.appointment = new ValidationError('validation_required', 'Selecione a consulta que será lembrada.');
    } else if (appointment.getString('status') === 'Cancelada') {
      errors.appointment = new ValidationError('appointment_canceled', 'A consulta foi cancelada.');
    } else if (appointment.getString('date') < now.date) {
      errors.appointment = new ValidationError('appointment_past', 'A consulta já aconteceu.');
    } else {
      animalId = appointment.getString('animal');
      tutorId = appointment.getString('tutor');
      referenceDate = appointment.getString('date');
    }
  } else if (kind === 'Vacinação') {
    record.set('appointment', '');
    const vaccination = find(app, 'vaccinations', record.getString('vaccination'));
    if (!vaccination) {
      errors.vaccination = new ValidationError('validation_required', 'Selecione a vacina que será lembrada.');
    } else if (!vaccination.getString('nextDate')) {
      errors.vaccination = new ValidationError('no_next_date', 'A vacina não tem próxima dose prevista.');
    } else {
      animalId = vaccination.getString('animal');
      referenceDate = vaccination.getString('nextDate');
    }
  }

  const animal = find(app, 'animals', animalId);
  // A consulta guarda o tutor da época (REQ 07); na vacina, o lembrete vai ao tutor atual do animal.
  const tutor = find(app, 'tutors', tutorId || (animal ? animal.getString('tutor') : ''));
  if (animalId && (!animal || !tutor)) {
    errors.animal = new ValidationError('validation_invalid', 'O animal ou o tutor não foi encontrado.');
  }
  if (Object.keys(errors).length) throw new BadRequestError('Não foi possível registrar a notificação.', errors);
  // Tipo ausente ou inválido: a validação da própria coleção responde.
  if (!animal) return false;

  record.set('animal', animal.id);
  record.set('tutor', tutor.id);
  record.set('referenceDate', referenceDate);
  record.set('recipientEmail', tutor.getString('email'));
  return true;
}

// Envia o e-mail quando o PocketBase tem SMTP configurado e o tutor tem e-mail cadastrado.
// Sem isso, a notificação fica "Registrada" para que a recepção avise o tutor por telefone.
function deliver(app, record) {
  const to = record.getString('recipientEmail');
  const settings = app.settings();
  if (!settings.smtp.enabled || !to) {
    record.set('status', 'Registrada');
    return;
  }
  try {
    app.newMailClient().send(new MailerMessage({
      from: { address: settings.meta.senderAddress, name: settings.meta.senderName },
      to: [{ address: to }],
      subject: record.getString('kind') === 'Consulta' ? 'Lembrete de consulta - VetCare' : 'Lembrete de vacinação - VetCare',
      text: record.getString('message'),
    }));
    record.set('status', 'Enviada');
  } catch (error) {
    app.logger().warn('Falha ao enviar notificação ao tutor', 'error', String(error));
    record.set('status', 'Falha');
  }
}

module.exports = { prepare, deliver };
