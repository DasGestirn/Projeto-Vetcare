import { useMemo, useState } from 'react';
import { Alert, Button, Group, Modal, Paper, Stack, Table, Text, Textarea, Title } from '@mantine/core';
import { PageHeader } from '../../components/PageHeader/PageHeader';
import { QueryState } from '../../components/QueryState';
import { useClinicMutation, useClinicQuery } from '../../hooks/useClinic';
import { clinicService } from '../../services/clinicService.js';
import { dateKey, formatDate, formatDateTime, formatPhone, shiftDate } from '../../utils/format.js';
import { appointmentMessage, notificationOutcome, vaccinationMessage } from '../../utils/notifications.js';
import { getErrorMessage } from '../../utils/pocketbaseErrors.js';

// REQ 16 — Notificar Tutor. RBAC (docs/RBAC.md): administração e recepção executam.
// Lista os lembretes pendentes (consultas próximas e vacinas com dose prevista) e o histórico de envios.
const APPOINTMENT_DAYS = 7;
const VACCINE_WINDOW_DAYS = 30;
const thStyle = { fontSize: 13, fontWeight: 700, color: 'var(--vc-muted)' };
const STATUS_COLORS = { Enviada: 'teal', Registrada: 'blue', Falha: 'red' };

const contact = (tutor) => [tutor?.email, formatPhone(tutor?.phone)].filter(Boolean).join(' · ') || '—';

function LastNotification({ notification }) {
  if (!notification) return <Text size="sm" c="dimmed">Nenhuma</Text>;
  return (
    <Stack gap={0}>
      <Text size="xs" fw={700} c={`${STATUS_COLORS[notification.status]}.8`}>{notification.status}</Text>
      <Text size="xs" c="dimmed">{formatDateTime(notification.created)}</Text>
    </Stack>
  );
}

function NotifyModal({ target, onClose, onDone }) {
  const [message, setMessage] = useState(target.message);
  const [error, setError] = useState(null);
  const mutation = useClinicMutation(clinicService.notify);
  const submit = async (event) => {
    event.preventDefault();
    if (mutation.isPending) return;
    setError(null);
    try {
      const notification = await mutation.mutateAsync({ kind: target.kind, appointment: target.appointment, vaccination: target.vaccination, message });
      onDone(notificationOutcome(notification, formatPhone(target.tutor?.phone)));
      onClose();
    } catch (failure) {
      setError(getErrorMessage(failure, 'Não foi possível registrar a notificação.'));
    }
  };
  return (
    <Modal opened onClose={() => { if (!mutation.isPending) onClose(); }} title={`Notificar tutor — ${target.kind}`} centered size="lg"
      closeOnClickOutside={!mutation.isPending} closeOnEscape={!mutation.isPending} withCloseButton={!mutation.isPending}>
      <form onSubmit={submit}>
        <Stack gap="sm">
          {error && <Alert color="red" role="alert">{error}</Alert>}
          <Text size="sm"><Text span fw={700}>Tutor:</Text> {target.tutor?.name || '—'} · <Text span fw={700}>Animal:</Text> {target.animalName}</Text>
          {target.tutor?.email
            ? <Text size="sm"><Text span fw={700}>E-mail:</Text> {target.tutor.email}</Text>
            : <Alert color="yellow">
              O tutor não tem e-mail cadastrado. A notificação será registrada para contato
              {target.tutor?.phone ? ` pelo telefone ${formatPhone(target.tutor.phone)}.` : ' por outro meio.'}
            </Alert>}
          <Textarea label="Mensagem" required autosize minRows={4} maxLength={2000} value={message}
            onChange={(event) => setMessage(event.currentTarget.value)} disabled={mutation.isPending} />
          <Group justify="flex-end" mt="md">
            <Button variant="default" disabled={mutation.isPending} onClick={onClose}>Cancelar</Button>
            <Button type="submit" loading={mutation.isPending} disabled={!message.trim()}>Notificar tutor</Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}

export function Notificacoes() {
  const [target, setTarget] = useState(null);
  const [notice, setNotice] = useState(null);
  const today = dateKey();
  const appointmentsEnd = shiftDate(APPOINTMENT_DAYS);
  const vaccinesStart = shiftDate(-VACCINE_WINDOW_DAYS);
  const vaccinesEnd = shiftDate(VACCINE_WINDOW_DAYS);
  const appointmentsQuery = useClinicQuery(['appointments', today, appointmentsEnd],
    (options) => clinicService.appointments(today, appointmentsEnd, options));
  const vaccinesQuery = useClinicQuery(['vaccinations-due', vaccinesStart, vaccinesEnd],
    (options) => clinicService.vaccinationsDue(vaccinesStart, vaccinesEnd, options));
  const notificationsQuery = useClinicQuery(['notifications'], clinicService.notifications);

  const notifications = notificationsQuery.data || [];
  // Última notificação de cada consulta ou vacina (a lista chega da mais recente para a mais antiga).
  const latest = useMemo(() => {
    const byKey = {};
    for (const record of notificationsQuery.data || []) {
      const key = record.appointment || record.vaccination;
      if (key && !byKey[key]) byKey[key] = record;
    }
    return byKey;
  }, [notificationsQuery.data]);
  const appointments = (appointmentsQuery.data || []).filter((record) => record.status === 'Agendada');
  const vaccines = vaccinesQuery.data || [];

  const notifyAppointment = (record) => {
    const tutor = record.expand?.tutor || record.expand?.animal?.expand?.tutor;
    const animalName = record.expand?.animal?.name || '—';
    setNotice(null);
    setTarget({
      kind: 'Consulta', appointment: record.id, tutor, animalName,
      message: appointmentMessage({ tutorName: tutor?.name || 'tutor', animalName, date: record.date, time: record.time,
        type: record.type, veterinarianName: record.expand?.veterinarian?.name }),
    });
  };
  const notifyVaccine = (record) => {
    const tutor = record.expand?.animal?.expand?.tutor;
    const animalName = record.expand?.animal?.name || '—';
    setNotice(null);
    setTarget({
      kind: 'Vacinação', vaccination: record.id, tutor, animalName,
      message: vaccinationMessage({ tutorName: tutor?.name || 'tutor', animalName, vaccineName: record.name, nextDate: record.nextDate, today }),
    });
  };

  return (
    <>
      <PageHeader title="Notificações" />
      {notice && <Alert color="teal" mb="md" withCloseButton onClose={() => setNotice(null)} role="status">{notice}</Alert>}
      <Stack gap="lg">
        <Paper withBorder p="lg">
          <Title order={4} mb={4}>Consultas dos próximos {APPOINTMENT_DAYS} dias</Title>
          <Text size="sm" c="dimmed" mb="md">Consultas agendadas de {formatDate(today)} a {formatDate(appointmentsEnd)}.</Text>
          <QueryState query={appointmentsQuery} empty={appointments.length === 0} emptyMessage="Nenhuma consulta agendada no período." />
          {!appointmentsQuery.isPending && !appointmentsQuery.isError && appointments.length > 0 && (
            <Table.ScrollContainer minWidth={760}>
              <Table verticalSpacing="sm" highlightOnHover>
                <Table.Thead><Table.Tr>
                  {['Data', 'Horário', 'Animal', 'Tutor', 'Contato', 'Veterinário', 'Última notificação'].map((label) => <Table.Th key={label} style={thStyle}>{label}</Table.Th>)}
                  <Table.Th />
                </Table.Tr></Table.Thead>
                <Table.Tbody>{appointments.map((record) => {
                  const tutor = record.expand?.tutor || record.expand?.animal?.expand?.tutor;
                  return (
                    <Table.Tr key={record.id}>
                      <Table.Td>{formatDate(record.date)}</Table.Td>
                      <Table.Td>{record.time}</Table.Td>
                      <Table.Td fw={500}>{record.expand?.animal?.name || '—'}</Table.Td>
                      <Table.Td>{tutor?.name || '—'}</Table.Td>
                      <Table.Td><Text size="sm">{contact(tutor)}</Text></Table.Td>
                      <Table.Td>{record.expand?.veterinarian?.name || '—'}</Table.Td>
                      <Table.Td><LastNotification notification={latest[record.id]} /></Table.Td>
                      <Table.Td><Button size="xs" variant="light" onClick={() => notifyAppointment(record)}>Notificar tutor</Button></Table.Td>
                    </Table.Tr>
                  );
                })}</Table.Tbody>
              </Table>
            </Table.ScrollContainer>
          )}
        </Paper>

        <Paper withBorder p="lg">
          <Title order={4} mb={4}>Vacinas com próxima dose prevista</Title>
          <Text size="sm" c="dimmed" mb="md">Doses previstas de {formatDate(vaccinesStart)} a {formatDate(vaccinesEnd)}, incluindo as atrasadas.</Text>
          <QueryState query={vaccinesQuery} empty={vaccines.length === 0} emptyMessage="Nenhuma dose prevista no período." />
          {!vaccinesQuery.isPending && !vaccinesQuery.isError && vaccines.length > 0 && (
            <Table.ScrollContainer minWidth={760}>
              <Table verticalSpacing="sm" highlightOnHover>
                <Table.Thead><Table.Tr>
                  {['Próxima dose', 'Vacina', 'Animal', 'Tutor', 'Contato', 'Última notificação'].map((label) => <Table.Th key={label} style={thStyle}>{label}</Table.Th>)}
                  <Table.Th />
                </Table.Tr></Table.Thead>
                <Table.Tbody>{vaccines.map((record) => {
                  const tutor = record.expand?.animal?.expand?.tutor;
                  return (
                    <Table.Tr key={record.id}>
                      <Table.Td>
                        <Stack gap={2} align="flex-start">
                          <Text size="sm">{formatDate(record.nextDate)}</Text>
                          {record.nextDate < today && <Text size="xs" fw={700} c="orange.8">Atrasada</Text>}
                        </Stack>
                      </Table.Td>
                      <Table.Td>{record.name}</Table.Td>
                      <Table.Td fw={500}>{record.expand?.animal?.name || '—'}</Table.Td>
                      <Table.Td>{tutor?.name || '—'}</Table.Td>
                      <Table.Td><Text size="sm">{contact(tutor)}</Text></Table.Td>
                      <Table.Td><LastNotification notification={latest[record.id]} /></Table.Td>
                      <Table.Td><Button size="xs" variant="light" onClick={() => notifyVaccine(record)}>Notificar tutor</Button></Table.Td>
                    </Table.Tr>
                  );
                })}</Table.Tbody>
              </Table>
            </Table.ScrollContainer>
          )}
        </Paper>

        <Paper withBorder p="lg">
          <Title order={4} mb="md">Histórico de notificações</Title>
          <QueryState query={notificationsQuery} empty={notifications.length === 0} emptyMessage="Nenhuma notificação registrada." />
          {!notificationsQuery.isPending && !notificationsQuery.isError && notifications.length > 0 && (
            <Table.ScrollContainer minWidth={760}>
              <Table verticalSpacing="sm">
                <Table.Thead><Table.Tr>
                  {['Registrada em', 'Tipo', 'Data de referência', 'Animal', 'Tutor', 'Destinatário', 'Situação', 'Enviada por'].map((label) => <Table.Th key={label} style={thStyle}>{label}</Table.Th>)}
                </Table.Tr></Table.Thead>
                <Table.Tbody>{notifications.map((record) => (
                  <Table.Tr key={record.id}>
                    <Table.Td>{formatDateTime(record.created)}</Table.Td>
                    <Table.Td>{record.kind}</Table.Td>
                    <Table.Td>{formatDate(record.referenceDate)}</Table.Td>
                    <Table.Td>{record.expand?.animal?.name || '—'}</Table.Td>
                    <Table.Td>{record.expand?.tutor?.name || '—'}</Table.Td>
                    <Table.Td>{record.recipientEmail || '—'}</Table.Td>
                    <Table.Td><Text size="sm" fw={700} c={`${STATUS_COLORS[record.status]}.8`}>{record.status}</Text></Table.Td>
                    <Table.Td>{record.sentByName || '—'}</Table.Td>
                  </Table.Tr>
                ))}</Table.Tbody>
              </Table>
            </Table.ScrollContainer>
          )}
        </Paper>
      </Stack>
      {target && <NotifyModal key={target.appointment || target.vaccination} target={target} onClose={() => setTarget(null)} onDone={setNotice} />}
    </>
  );
}
