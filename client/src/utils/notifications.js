import { formatDate } from './format.js';

// REQ 16 — Textos-padrão dos lembretes. A recepção pode editá-los antes de enviar.
export function appointmentMessage({ tutorName, animalName, date, time, type, veterinarianName }) {
  const detail = [type && `(${type})`, `para ${formatDate(date)}`, time && `às ${time}`, veterinarianName && `com ${veterinarianName}`]
    .filter(Boolean).join(' ');
  return `Olá, ${tutorName}! Lembramos que ${animalName} tem atendimento agendado ${detail} na clínica VetCare. `
    + 'Em caso de imprevisto, entre em contato para remarcar.';
}

export function vaccinationMessage({ tutorName, animalName, vaccineName, nextDate, today }) {
  const when = nextDate < today ? `estava prevista para ${formatDate(nextDate)}` : `está prevista para ${formatDate(nextDate)}`;
  return `Olá, ${tutorName}! A próxima dose da vacina ${vaccineName} de ${animalName} ${when}. `
    + 'Entre em contato com a clínica VetCare para agendar a aplicação.';
}

// Resultado mostrado à recepção depois do registro, conforme a situação gravada pelo backend.
export function notificationOutcome(notification, phone) {
  const call = phone ? ` Avise o tutor pelo telefone ${phone}.` : ' Avise o tutor por outro meio de contato.';
  if (notification.status === 'Enviada') return `E-mail enviado para ${notification.recipientEmail}.`;
  if (notification.status === 'Falha') return `O envio do e-mail para ${notification.recipientEmail} falhou e ficou registrado.${call}`;
  const reason = notification.recipientEmail ? 'o envio de e-mail não está configurado no servidor' : 'o tutor não tem e-mail cadastrado';
  return `Notificação registrada sem e-mail, pois ${reason}.${call}`;
}
