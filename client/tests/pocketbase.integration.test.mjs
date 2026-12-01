import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import PocketBase from 'pocketbase';
import { pb } from '../src/pocketbase.js';
import { authService } from '../src/services/authService.js';
import { userService } from '../src/services/userService.js';
import { clinicService } from '../src/services/clinicService.js';
import { requireRole, guestLoader } from '../src/utils/authLoaders.js';
import { dateKey, financialSummary, formatCpf, formatPhone, monthBounds, onlyDigits } from '../src/utils/format.js';
import { appointmentMessage, notificationOutcome, vaccinationMessage } from '../src/utils/notifications.js';
import {
  buildClinicalReport, buildFinancialReport, buildGeneralReport, buildOperationalReport, csvCell, toCsv,
} from '../src/utils/reports.js';
import { getErrorMessage } from '../src/utils/pocketbaseErrors.js';
import { isValidCpf, isValidCrmv, isValidPhone, normalizeCrmv } from '../src/utils/validation.js';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const executable = process.env.POCKETBASE_BIN || join(root, 'server', process.platform === 'win32' ? 'pocketbase.exe' : 'pocketbase');

// REQ 16 — Servidor SMTP mínimo, só para os testes: aceita qualquer mensagem e guarda o conteúdo recebido.
async function startSmtpSink() {
  const messages = [];
  const server = createServer((socket) => {
    let buffer = '';
    let data = null;
    socket.write('220 vetcare-test ESMTP\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (let end = buffer.indexOf('\r\n'); end >= 0; end = buffer.indexOf('\r\n')) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (data) {
          if (line === '.') { messages.push(data.join('\n')); data = null; socket.write('250 OK\r\n'); } else data.push(line);
          continue;
        }
        const command = line.slice(0, 4).toUpperCase();
        if (command === 'EHLO' || command === 'HELO') socket.write('250-vetcare-test\r\n250 8BITMIME\r\n');
        else if (command === 'DATA') { data = []; socket.write('354 Envie a mensagem\r\n'); }
        else if (command === 'QUIT') { socket.write('221 Até logo\r\n'); socket.end(); }
        else socket.write('250 OK\r\n');
      }
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return { port: server.address().port, messages, close: () => new Promise((done) => server.close(done)) };
}

test('Integração real com PocketBase isolado (sem alterar server/pb_data)', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'vetcare-test-'));
  const probe = createServer();
  await new Promise((done) => probe.listen(0, '127.0.0.1', done));
  const port = probe.address().port;
  await new Promise((done) => probe.close(done));
  const url = `http://127.0.0.1:${port}`;
  let server;
  let serverError = '';
  const stop = async () => {
    if (server && server.exitCode === null) {
      const exited = new Promise((done) => server.once('exit', done));
      server.kill();
      await exited;
    }
  };
  const start = async () => {
    server = spawn(executable, ['serve', '--http', `127.0.0.1:${port}`, '--dir', directory,
      '--migrationsDir', join(root, 'server/pb_migrations'), '--hooksDir', join(root, 'server/pb_hooks'), '--automigrate=false'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    server.on('error', (error) => { serverError = error.message; });
    server.stderr.on('data', (data) => { serverError += data.toString(); });
    for (let attempt = 0; attempt < 100; attempt++) {
      if (serverError || server.exitCode !== null) throw new Error(`Falha ao iniciar PocketBase: ${serverError || 'verifique as migrações'}`);
      try { if ((await fetch(`${url}/api/health`)).ok) return; } catch { /* aguarda inicialização */ }
      await delay(100);
    }
    throw new Error('PocketBase não iniciou no prazo esperado.');
  };
  // Superusuário só para os testes, usado para configurar o SMTP do REQ 16.
  const superuserLogin = ['superuser@vetcare.test', 'superuser-teste-123'];
  execFileSync(executable, ['superuser', 'upsert', ...superuserLogin, '--dir', directory], { stdio: 'ignore', windowsHide: true });
  t.after(async () => {
    pb.authStore.clear();
    await stop();
    assert.equal(dirname(directory), resolve(tmpdir()));
    assert.ok(basename(directory).startsWith('vetcare-test-'));
    await rm(directory, { recursive: true, force: true });
  });
  await start();
  pb.baseURL = url;
  const admin = new PocketBase(url);
  const reception = new PocketBase(url);
  const vet = new PocketBase(url);
  const anonymous = new PocketBase(url);
  const superuser = new PocketBase(url);
  await superuser.collection('_superusers').authWithPassword(...superuserLogin);
  await admin.collection('users').authWithPassword('adm.lucio@vetcare.com', 'lucio123456');
  await reception.collection('users').authWithPassword('rec.priscila@vetcare.com', 'priscila123456');
  await vet.collection('users').authWithPassword('vet.emily@vetcare.com', 'emily123456');
  const as = (actor) => pb.authStore.save(actor.authStore.token, actor.authStore.record);
  const denied = (error) => [400, 403, 404].includes(error.status);
  let tutor, animal, payment, visit, vaccine, prescription;
  const today = dateKey();
  const shiftDays = (days) => {
    const date = new Date();
    date.setDate(date.getDate() + days);
    return dateKey(date);
  };
  // O backend usa o horário da clínica (UTC−3). Amanhã e dois dias atrás são futuro e passado em qualquer fuso.
  const tomorrow = shiftDays(1);
  const past = shiftDays(-2);

  await t.test('Instalação limpa preserva três contas e atribui os perfis corretos', async () => {
    const users = await admin.collection('users').getFullList();
    assert.equal(users.length, 3);
    assert.equal(admin.authStore.record.role, 'administracao');
    assert.equal(reception.authStore.record.role, 'recepcao');
    assert.equal(vet.authStore.record.role, 'veterinario');
  });

  await t.test('REQ 03 — Solicitação de recuperação de senha valida e-mail e passa pelo serviço', async () => {
    await assert.rejects(() => authService.requestPasswordReset('   '), /Informe o e-mail/);
    await assert.rejects(() => authService.requestPasswordReset('invalido'), (error) => error.status === 400);
    await assert.doesNotReject(() => authService.requestPasswordReset('nao-cadastrado@vetcare.test'));
  });

  await t.test('CRUD de usuários pelo serviço, senha opcional e persistência em nova sessão', async () => {
    as(admin);
    const data = { name: 'Usuário de teste', email: 'integration@example.test', role: 'recepcao', password: 'integration123', passwordConfirm: 'integration123' };
    const created = await userService.createUser(data);
    assert.ok((await userService.listUsers()).some((user) => user.id === created.id));
    await userService.updateUser(created.id, { ...data, name: 'Nome atualizado', password: '', passwordConfirm: '' });
    const independent = new PocketBase(url);
    await independent.collection('users').authWithPassword(data.email, data.password);
    assert.equal(independent.authStore.record.name, 'Nome atualizado');
    await assert.rejects(() => userService.createUser(data), (error) => error.status === 400);
    await assert.rejects(() => userService.updateUser(created.id, { ...data, passwordConfirm: 'diferente' }), /senhas não coincidem/);
    await userService.updateUser(created.id, { ...data, password: 'updated12345', passwordConfirm: 'updated12345' });
    independent.authStore.clear();
    await assert.rejects(() => independent.collection('users').authWithPassword(data.email, data.password));
    independent.authStore.clear();
    await independent.collection('users').authWithPassword(data.email, 'updated12345');
    await userService.deleteUser(created.id);
    await assert.rejects(() => admin.collection('users').getOne(created.id), (error) => error.status === 404);
    await assert.rejects(() => userService.deleteUser(admin.authStore.record.id), denied);
  });

  await t.test('Recepção e veterinário não administram usuários nem elevam o próprio perfil', async () => {
    for (const actor of [reception, vet]) {
      await assert.rejects(() => actor.collection('users').update(actor.authStore.record.id, { role: 'administracao' }), denied);
      await assert.rejects(() => actor.collection('users').create({ name: 'Intruso', email: 'blocked@example.test', role: 'administracao', password: 'blocked12345', passwordConfirm: 'blocked12345' }), denied);
      await assert.rejects(() => actor.collection('users').delete(admin.authStore.record.id), denied);
    }
    assert.ok(!(await reception.collection('users').getFullList()).some((record) => record.id === admin.authStore.record.id));
  });

  await t.test('Cadastros reais de tutores e animais com relações, edição e busca', async () => {
    as(reception);
    tutor = await clinicService.saveTutor(null, { name: 'Tutor integração', cpf: '390.533.447-05', phone: '71999999999' });
    tutor = await clinicService.saveTutor(tutor.id, { ...tutor, name: 'Tutor atualizado', phone: '71988888888' });
    animal = await clinicService.saveAnimal(null, { name: 'Animal integração', species: 'Cão', breed: 'SRD', sex: 'Macho', birthDate: '2020-01-01', tutor: tutor.id, active: true });
    animal = await clinicService.saveAnimal(animal.id, { ...animal, name: 'Animal atualizado' });
    const loaded = (await clinicService.animals()).find((record) => record.id === animal.id);
    assert.equal(loaded.expand.tutor.name, 'Tutor atualizado');
    assert.equal(loaded.name, 'Animal atualizado');
    assert.ok((await clinicService.tutors()).some((record) => record.id === tutor.id));
    await assert.rejects(() => clinicService.saveAnimal(null, { ...animal, birthDate: '2026-02-31' }), (error) => error.status === 400);
  });

  await t.test('REQ 04 — Tutor normaliza dados, valida CPF e telefone e impede CPF duplicado', async () => {
    as(reception);
    const created = await clinicService.saveTutor(null, {
      name: '  Maria   da Silva ', cpf: '111.444.777-35', phone: '(71) 3333-4444', email: ' Maria@Exemplo.COM ', address: ' Rua A, 10 ',
    });
    assert.deepEqual(
      [created.name, created.cpf, created.phone, created.email, created.address],
      ['Maria da Silva', '11144477735', '7133334444', 'maria@exemplo.com', 'Rua A, 10'],
    );
    // A normalização também vale para clientes da API que não usam o serviço do frontend.
    const raw = await reception.collection('tutors').create({ name: 'Cliente API', cpf: '935.411.347-80', phone: '(71) 98765-4321' });
    assert.deepEqual([raw.cpf, raw.phone], ['93541134780', '71987654321']);

    const invalid = (field, code) => (error) => error.status === 400 && error.response?.data?.[field]?.code === code;
    const base = { name: 'Inválido', cpf: '52998224725', phone: '71912345678' };
    await assert.rejects(() => clinicService.saveTutor(null, { ...base, cpf: '111.444.777-36' }), invalid('cpf', 'invalid_cpf'));
    await assert.rejects(() => clinicService.saveTutor(null, { ...base, cpf: '000.000.000-00' }), invalid('cpf', 'invalid_cpf'));
    await assert.rejects(() => clinicService.saveTutor(null, { ...base, cpf: '' }), invalid('cpf', 'validation_required'));
    await assert.rejects(() => clinicService.saveTutor(null, { ...base, phone: '7199' }), invalid('phone', 'invalid_phone'));
    await assert.rejects(() => clinicService.saveTutor(null, { ...base, phone: '' }), invalid('phone', 'validation_required'));
    await assert.rejects(() => clinicService.saveTutor(null, { ...base, email: 'sem-arroba' }), invalid('email', 'validation_is_email'));
    await assert.rejects(() => clinicService.saveTutor(null, { ...base, name: '   ' }), invalid('name', 'validation_required'));
    const invalidCpf = await clinicService.saveTutor(null, { ...base, cpf: '111.444.777-36' }).catch((error) => error);
    assert.equal(getErrorMessage(invalidCpf), 'CPF: Informe um CPF válido.');

    const duplicate = (error) => invalid('cpf', 'validation_not_unique')(error) && getErrorMessage(error) === 'CPF: já existe um registro com este valor.';
    await assert.rejects(() => clinicService.saveTutor(null, { ...base, cpf: '111.444.777-35' }), duplicate);
    await assert.rejects(() => clinicService.saveTutor(raw.id, { ...raw, cpf: created.cpf }), duplicate);
    // Editar mantendo o próprio CPF não é duplicidade.
    assert.equal((await clinicService.saveTutor(created.id, { ...created, phone: '71988887777' })).phone, '71988887777');
    // O índice único também barra cadastros simultâneos com o mesmo CPF.
    const attempts = await Promise.allSettled([1, 2].map(() => clinicService.saveTutor(null, base)));
    assert.equal(attempts.filter((result) => result.status === 'fulfilled').length, 1);
    await clinicService.deleteTutor(attempts.find((result) => result.status === 'fulfilled').value.id);

    // Sem permissão, a resposta não revela se o CPF já está cadastrado.
    const anonymousAttempt = await anonymous.collection('tutors').create({ ...base, cpf: created.cpf }).catch((error) => error);
    assert.ok(denied(anonymousAttempt));
    assert.equal(anonymousAttempt.response?.data?.cpf, undefined);
    await clinicService.deleteTutor(created.id);
    await clinicService.deleteTutor(raw.id);
  });

  await t.test('REQ 04 — Exclusão de tutor respeita perfis e vínculos com animais e pagamentos', async () => {
    as(vet);
    // Veterinário consulta, cadastra e altera tutores (CRU), mas não exclui.
    let byVet = await clinicService.saveTutor(null, { name: 'Tutor do veterinário', cpf: '52998224725', phone: '71912345678' });
    byVet = await clinicService.saveTutor(byVet.id, { ...byVet, name: 'Tutor do veterinário editado' });
    assert.ok((await clinicService.tutors()).some((record) => record.name === 'Tutor do veterinário editado'));
    await assert.rejects(() => clinicService.deleteTutor(byVet.id), denied);

    as(reception);
    const withAnimal = await clinicService.deleteTutor(tutor.id).catch((error) => error);
    assert.equal(withAnimal.status, 400);
    assert.match(getErrorMessage(withAnimal, 'Tutor vinculado.'), /Tutor vinculado/);
    const linkedPayment = await clinicService.savePayment(null, { tutor: byVet.id, date: today, amount: '1', status: 'Pendente' });
    await assert.rejects(() => clinicService.deleteTutor(byVet.id), (error) => error.status === 400);
    await reception.collection('payments').delete(linkedPayment.id);
    await clinicService.deleteTutor(byVet.id);
    await assert.rejects(() => reception.collection('tutors').getOne(byVet.id), (error) => error.status === 404);
    assert.ok(await reception.collection('tutors').getOne(tutor.id));

    as(admin);
    const byAdmin = await clinicService.saveTutor(null, { name: 'Tutor temporário', cpf: '52998224725', phone: '7133334444' });
    await clinicService.deleteTutor(byAdmin.id);
    await assert.rejects(() => anonymous.collection('tutors').delete(tutor.id), denied);
    assert.equal((await anonymous.collection('tutors').getList(1, 10)).totalItems, 0);
  });

  await t.test('REQ 05 — Animal exige sexo e tutor, normaliza textos e recusa nascimento futuro', async () => {
    as(reception);
    const base = { name: '  Thor ', species: ' Cão ', breed: ' Labrador   Retriever ', sex: 'Macho', birthDate: '', tutor: tutor.id, active: true };
    const created = await clinicService.saveAnimal(null, base);
    assert.deepEqual([created.name, created.species, created.breed, created.sex], ['Thor', 'Cão', 'Labrador Retriever', 'Macho']);
    // A normalização também vale para clientes da API que não usam o serviço do frontend.
    const raw = await reception.collection('animals').create({ name: ' Mel  ', species: 'Gato', sex: 'Fêmea', tutor: tutor.id, active: true });
    assert.equal(raw.name, 'Mel');

    const invalid = (field, code) => (error) => error.status === 400 && error.response?.data?.[field]?.code === code;
    await assert.rejects(() => clinicService.saveAnimal(null, { ...base, sex: '' }), invalid('sex', 'validation_required'));
    await assert.rejects(() => clinicService.saveAnimal(null, { ...base, sex: 'Outro' }), invalid('sex', 'validation_invalid_value'));
    await assert.rejects(() => clinicService.saveAnimal(null, { ...base, tutor: '' }), invalid('tutor', 'validation_required'));
    await assert.rejects(() => clinicService.saveAnimal(null, { ...base, species: '  ' }), invalid('species', 'validation_required'));
    const future = await clinicService.saveAnimal(null, { ...base, birthDate: '2999-01-01' }).catch((error) => error);
    assert.ok(invalid('birthDate', 'invalid_date')(future));
    assert.equal(getErrorMessage(future), 'Data de nascimento: A data de nascimento não pode ser futura.');
    const missingSex = await clinicService.saveAnimal(null, { ...base, sex: '' }).catch((error) => error);
    assert.equal(getErrorMessage(missingSex), 'Sexo: preenchimento obrigatório.');
    assert.equal((await clinicService.saveAnimal(created.id, { ...created, birthDate: today })).birthDate, today);
    await clinicService.deleteAnimal(created.id);
    await clinicService.deleteAnimal(raw.id);
  });

  await t.test('REQ 05 — Exclusão de animal respeita perfis e preserva animais com histórico', async () => {
    as(vet);
    // Veterinário consulta, cadastra e altera animais (CRU), mas não exclui.
    let byVet = await clinicService.saveAnimal(null, { name: 'Pipoca', species: 'Gato', breed: '', sex: 'Fêmea', birthDate: '', tutor: tutor.id, active: true });
    byVet = await clinicService.saveAnimal(byVet.id, { ...byVet, name: 'Pipoca editada' });
    assert.equal(byVet.name, 'Pipoca editada');
    await assert.rejects(() => clinicService.deleteAnimal(byVet.id), denied);
    const vaccination = await clinicService.saveClinical('vaccinations', null, { animal: byVet.id, veterinarian: vet.authStore.record.id, date: today, name: 'V4', nextDate: '' });

    as(reception);
    // Com registro clínico vinculado, o PocketBase recusa a exclusão; o cadastro pode ser inativado.
    const blocked = await clinicService.deleteAnimal(byVet.id).catch((error) => error);
    assert.equal(blocked.status, 400);
    assert.match(getErrorMessage(blocked, 'Animal com histórico.'), /Animal com histórico/);
    assert.equal((await clinicService.setAnimalActive(byVet.id, false)).active, false);
    assert.equal((await reception.collection('vaccinations').getOne(vaccination.id)).animal, byVet.id);

    // Sem vínculos, recepção e administração excluem.
    const free = await clinicService.saveAnimal(null, { name: 'Sem vínculo', species: 'Cão', sex: 'Macho', tutor: tutor.id, active: true });
    await clinicService.deleteAnimal(free.id);
    await assert.rejects(() => reception.collection('animals').getOne(free.id), (error) => error.status === 404);
    as(admin);
    const byAdmin = await clinicService.saveAnimal(null, { name: 'Temporário', species: 'Ave', sex: 'Macho', tutor: tutor.id, active: true });
    await clinicService.deleteAnimal(byAdmin.id);
    await assert.rejects(() => anonymous.collection('animals').delete(animal.id), denied);
  });

  let paulo;
  const pauloData = {
    name: ' Dr. Paulo Reis ', email: ' Paulo.Reis@VetCare.com ', crmv: 'ba 01234', specialty: ' Dermatologia ',
    phone: '(71) 98888-7777', password: 'paulo123456', passwordConfirm: 'paulo123456',
  };

  await t.test('REQ 06 — Administração cadastra veterinário com conta de acesso e CRMV único', async () => {
    as(admin);
    paulo = await clinicService.createVeterinarian(pauloData);
    assert.deepEqual(
      [paulo.name, paulo.email, paulo.role, paulo.crmv, paulo.specialty, paulo.phone],
      ['Dr. Paulo Reis', 'paulo.reis@vetcare.com', 'veterinario', 'CRMV-BA 1234', 'Dermatologia', '71988887777'],
    );
    const independent = new PocketBase(url);
    await independent.collection('users').authWithPassword('paulo.reis@vetcare.com', pauloData.password);
    assert.equal(independent.authStore.record.role, 'veterinario');

    const invalid = (field, code) => (error) => error.status === 400 && error.response?.data?.[field]?.code === code;
    const other = { ...pauloData, email: 'outro.vet@vetcare.com' };
    await assert.rejects(() => clinicService.createVeterinarian({ ...other, crmv: 'CRMV-XX 123' }), invalid('crmv', 'invalid_crmv'));
    await assert.rejects(() => clinicService.createVeterinarian({ ...other, crmv: '1234567' }), invalid('crmv', 'invalid_crmv'));
    await assert.rejects(() => clinicService.createVeterinarian({ ...other, crmv: 'SP 1', phone: '7199' }), invalid('phone', 'invalid_phone'));
    const duplicate = await clinicService.createVeterinarian({ ...other, crmv: 'CRMV-BA 1234' }).catch((error) => error);
    assert.ok(invalid('crmv', 'validation_not_unique')(duplicate));
    assert.equal(getErrorMessage(duplicate), 'CRMV: já existe um registro com este valor.');
    // A normalização também vale para clientes da API que não usam o serviço do frontend.
    const raw = await admin.collection('users').create({ ...other, role: 'veterinario', crmv: '987/sp', phone: '(11) 3333-4444' });
    assert.deepEqual([raw.crmv, raw.phone], ['CRMV-SP 987', '1133334444']);
    await admin.collection('users').delete(raw.id);

    // Recepção e veterinário não cadastram veterinários (RBAC: recepção R, veterinário RU).
    for (const actor of [reception, vet]) {
      as(actor);
      await assert.rejects(() => clinicService.createVeterinarian({ ...other, crmv: 'SP 2' }), denied);
    }
    as(reception);
    const listed = (await clinicService.veterinarians()).find((record) => record.id === paulo.id);
    assert.deepEqual([listed.crmv, listed.specialty], ['CRMV-BA 1234', 'Dermatologia']);
  });

  await t.test('REQ 06 — Recepção só consulta; veterinário altera apenas os próprios dados e não o CRMV', async () => {
    as(reception);
    assert.ok((await clinicService.veterinarians()).some((record) => record.id === vet.authStore.record.id));
    await assert.rejects(() => clinicService.saveVeterinarian(vet.authStore.record.id, { name: 'Mudança indevida', specialty: '', phone: '' }), denied);
    as(admin);
    const updated = await clinicService.saveVeterinarian(vet.authStore.record.id, { name: 'Dra. Emily', crmv: 'CRMV-BA 999', specialty: 'Clínica geral', phone: '71911111111' });
    assert.deepEqual([updated.specialty, updated.crmv], ['Clínica geral', 'CRMV-BA 999']);
    await assert.rejects(() => clinicService.saveVeterinarian(paulo.id, { ...paulo, crmv: 'BA 999' }), (error) => error.response?.data?.crmv?.code === 'validation_not_unique');

    as(vet);
    const own = await clinicService.saveVeterinarian(vet.authStore.record.id, { name: 'Dra. Emily', specialty: 'Cardiologia', phone: '(71) 3222-1111' });
    assert.deepEqual([own.specialty, own.phone, own.crmv], ['Cardiologia', '7132221111', 'CRMV-BA 999']);
    await assert.rejects(() => vet.collection('users').update(vet.authStore.record.id, { crmv: 'CRMV-BA 1000' }), denied);
    await assert.rejects(() => clinicService.saveVeterinarian(paulo.id, { name: 'Edição indevida', specialty: '', phone: '' }), denied);
    assert.equal((await admin.collection('users').getOne(paulo.id)).name, 'Dr. Paulo Reis');
  });

  await t.test('REQ 06 — Só a administração exclui veterinários, e quem tem histórico é preservado', async () => {
    for (const actor of [reception, vet]) {
      as(actor);
      await assert.rejects(() => clinicService.deleteVeterinarian(paulo.id), denied);
    }
    const patient = await reception.collection('animals').create({ name: 'Paciente do Paulo', species: 'Cão', sex: 'Macho', tutor: tutor.id, active: true });
    const pauloSession = new PocketBase(url);
    await pauloSession.collection('users').authWithPassword('paulo.reis@vetcare.com', pauloData.password);
    await pauloSession.collection('vaccinations').create({ animal: patient.id, veterinarian: paulo.id, date: today, name: 'Antirrábica' });

    as(admin);
    const blocked = await clinicService.deleteVeterinarian(paulo.id).catch((error) => error);
    assert.equal(blocked.status, 400);
    assert.ok(await admin.collection('users').getOne(paulo.id));
    const temporary = await clinicService.createVeterinarian({ ...pauloData, email: 'temporario@vetcare.com', crmv: 'CRMV-SP 77' });
    await clinicService.deleteVeterinarian(temporary.id);
    await assert.rejects(() => admin.collection('users').getOne(temporary.id), (error) => error.status === 404);
  });

  await t.test('Agenda persiste, impede conflito concorrente e permite cancelar e reutilizar horário', async () => {
    as(reception);
    const payload = { animal: animal.id, veterinarian: vet.authStore.record.id, date: tomorrow, time: '09:00', type: 'Consulta' };
    const attempts = await Promise.allSettled([clinicService.schedule(payload), clinicService.schedule(payload)]);
    assert.equal(attempts.filter((result) => result.status === 'fulfilled').length, 1);
    const appointment = attempts.find((result) => result.status === 'fulfilled').value;
    const loaded = (await clinicService.appointments(tomorrow, tomorrow)).find((record) => record.id === appointment.id);
    assert.equal(loaded.expand.animal.expand.tutor.id, tutor.id);
    await assert.rejects(() => reception.collection('appointments').update(appointment.id, { status: 'Cancelada', time: '10:00' }), denied);
    await clinicService.cancel(appointment.id);
    assert.equal((await reception.collection('appointments').getOne(appointment.id)).status, 'Cancelada');
    await clinicService.schedule(payload);
    assert.equal((await clinicService.appointments(tomorrow, tomorrow)).filter((record) => record.status === 'Agendada').length, 1);
  });

  await t.test('REQ 07 — Consulta relaciona animal, tutor, veterinário, data e horário', async () => {
    as(reception);
    const otherTutor = await clinicService.saveTutor(null, { name: 'Outro tutor', cpf: '52998224725', phone: '71912345678' });
    const bidu = await clinicService.saveAnimal(null, { name: 'Bidu', species: 'Cão', sex: 'Macho', tutor: tutor.id, active: true });
    const appointment = await clinicService.schedule({ animal: bidu.id, veterinarian: paulo.id, date: tomorrow, time: '11:00', type: '  Retorno   pós-cirúrgico ' });
    assert.deepEqual([appointment.tutor, appointment.type, appointment.status], [tutor.id, 'Retorno pós-cirúrgico', 'Agendada']);
    const loaded = (await clinicService.appointments(tomorrow, tomorrow)).find((record) => record.id === appointment.id);
    assert.deepEqual([loaded.expand.tutor.name, loaded.expand.animal.name, loaded.expand.veterinarian.name], ['Tutor atualizado', 'Bidu', 'Dr. Paulo Reis']);

    // O tutor vem sempre do animal, mesmo que outro cliente da API informe um tutor diferente.
    const raw = await reception.collection('appointments').create({ animal: bidu.id, tutor: otherTutor.id, veterinarian: vet.authStore.record.id, date: tomorrow, time: '15:00', type: 'Consulta', status: 'Agendada' });
    assert.equal(raw.tutor, tutor.id);
    // O cancelamento não altera o tutor, e o histórico mantém o tutor da época se o animal mudar de tutor.
    await assert.rejects(() => reception.collection('appointments').update(raw.id, { status: 'Cancelada', tutor: otherTutor.id }), denied);
    await clinicService.cancel(raw.id);
    await clinicService.saveAnimal(bidu.id, { ...bidu, tutor: otherTutor.id });
    assert.equal((await reception.collection('appointments').getOne(appointment.id)).tutor, tutor.id);
    const next = await clinicService.schedule({ animal: bidu.id, veterinarian: paulo.id, date: tomorrow, time: '16:00', type: 'Consulta' });
    assert.equal(next.tutor, otherTutor.id);
    // O tutor com consultas registradas continua protegido contra exclusão.
    await assert.rejects(() => clinicService.deleteTutor(tutor.id), (error) => error.status === 400);
  });

  await t.test('REQ 07 — Agendamento recusa data passada, animal inativo, conflitos e quem não é veterinário', async () => {
    as(reception);
    const invalid = (field, code) => (error) => error.status === 400 && error.response?.data?.[field]?.code === code;
    const base = { animal: animal.id, veterinarian: paulo.id, date: tomorrow, time: '14:00', type: 'Consulta' };

    const pastDate = await clinicService.schedule({ ...base, date: past }).catch((error) => error);
    assert.ok(invalid('date', 'past_date')(pastDate));
    assert.equal(getErrorMessage(pastDate), 'Data: Não é possível agendar em uma data passada.');

    const inactive = await clinicService.saveAnimal(null, { name: 'Inativo', species: 'Gato', sex: 'Fêmea', tutor: tutor.id, active: false });
    await assert.rejects(() => clinicService.schedule({ ...base, animal: inactive.id }), invalid('animal', 'inactive_animal'));

    await clinicService.schedule(base);
    const luna = await clinicService.saveAnimal(null, { name: 'Luna', species: 'Gata', sex: 'Fêmea', tutor: tutor.id, active: true });
    const vetBusy = await clinicService.schedule({ ...base, animal: luna.id }).catch((error) => error);
    assert.ok(invalid('veterinarian', 'slot_taken')(vetBusy));
    assert.equal(getErrorMessage(vetBusy), 'Veterinário: Já possui consulta agendada neste horário.');
    const animalBusy = await clinicService.schedule({ ...base, veterinarian: vet.authStore.record.id }).catch((error) => error);
    assert.ok(invalid('animal', 'animal_busy')(animalBusy));
    assert.equal(getErrorMessage(animalBusy), 'Animal: Já possui consulta agendada neste horário.');

    // O índice único também barra o mesmo animal em dois veterinários ao mesmo tempo.
    const attempts = await Promise.allSettled([paulo.id, vet.authStore.record.id].map((veterinarian) => clinicService.schedule({ ...base, time: '17:00', veterinarian })));
    assert.equal(attempts.filter((result) => result.status === 'fulfilled').length, 1);

    await assert.rejects(() => clinicService.schedule({ ...base, time: '10:00', veterinarian: admin.authStore.record.id }), denied);
    await assert.rejects(() => clinicService.schedule({ ...base, time: '12:30' }), invalid('time', 'validation_invalid_format'));
    await assert.rejects(() => anonymous.collection('appointments').create({ ...base, time: '16:00', status: 'Agendada' }), denied);
  });

  await t.test('REQ 11 — Atendimentos, vacinas e prescrições reais respeitam os perfis de leitura e escrita', async () => {
    as(vet);
    const author = { animal: animal.id, veterinarian: vet.authStore.record.id, date: today };
    visit = await clinicService.saveClinical('medical_records', null, {
      ...author,
      title: '  Consulta   clínica ',
      diagnosis: '  Otite   externa bilateral  ',
      procedures: '  Otoscopia   e limpeza auricular  ',
      notes: '  Registro de integração.  ',
    });
    assert.deepEqual(
      [visit.title, visit.diagnosis, visit.procedures, visit.notes],
      ['Consulta clínica', 'Otite externa bilateral', 'Otoscopia e limpeza auricular', 'Registro de integração.'],
    );

    vaccine = await clinicService.saveClinical('vaccinations', null, { ...author, name: 'Vacina teste', nextDate: '' });
    prescription = await clinicService.saveClinical('prescriptions', null, { ...author, title: 'Prescrição teste', instructions: 'Instruções de integração.', active: true });
    visit = await clinicService.saveClinical('medical_records', visit.id, {
      ...author,
      title: 'Consulta atualizada',
      diagnosis: 'Otite externa em remissão',
      procedures: 'Reavaliação otoscópica',
      notes: 'Observações atualizadas.',
    });
    const loadedVisit = (await clinicService.clinical('medical_records', animal.id))[0];
    assert.deepEqual(
      [loadedVisit.title, loadedVisit.diagnosis, loadedVisit.procedures, loadedVisit.notes],
      ['Consulta atualizada', 'Otite externa em remissão', 'Reavaliação otoscópica', 'Observações atualizadas.'],
    );

    // Administração lê prontuário completo, mas não cria nem edita.
    const adminVisit = await admin.collection('medical_records').getOne(visit.id);
    assert.deepEqual([adminVisit.diagnosis, adminVisit.procedures], ['Otite externa em remissão', 'Reavaliação otoscópica']);
    await assert.rejects(() => reception.collection('medical_records').update(visit.id, { title: 'Indevido' }), denied);
    await assert.rejects(() => admin.collection('medical_records').update(visit.id, { title: 'Indevido', diagnosis: 'Indevido' }), denied);

    await clinicService.saveClinical('vaccinations', vaccine.id, { ...author, name: 'Vacina atualizada', nextDate: today });
    await clinicService.saveClinical('prescriptions', prescription.id, { ...author, title: 'Prescrição teste', instructions: 'Instruções atualizadas.', active: false });
    assert.equal((await clinicService.clinical('vaccinations', animal.id))[0].name, 'Vacina atualizada');
    assert.equal((await clinicService.clinical('prescriptions', animal.id))[0].active, false);

    // Recepção não lê histórico clínico, mas lê vacinas e prescrições.
    await assert.rejects(() => reception.collection('medical_records').getOne(visit.id), denied);
    assert.equal((await reception.collection('medical_records').getList(1, 10)).totalItems, 0);
    assert.equal((await reception.collection('vaccinations').getOne(vaccine.id)).id, vaccine.id);
    assert.equal((await reception.collection('prescriptions').getOne(prescription.id)).id, prescription.id);
    await assert.rejects(() => reception.collection('vaccinations').create({ ...author, name: 'Indevida' }), denied);
    await assert.rejects(() => reception.collection('prescriptions').create({ ...author, title: 'Indevida', instructions: 'Indevida' }), denied);
    await assert.rejects(() => admin.collection('medical_records').create({ ...author, title: 'Indevido', notes: 'Indevido' }), denied);
    await assert.rejects(() => admin.collection('vaccinations').create({ ...author, name: 'Indevida' }), denied);
    await assert.rejects(() => admin.collection('prescriptions').create({ ...author, title: 'Indevida', instructions: 'Indevida' }), denied);
    await assert.rejects(() => vet.collection('vaccinations').create({ ...author, name: 'Inválida', nextDate: '2000-01-01' }), (error) => error.status === 400);
    await assert.rejects(() => vet.collection('vaccinations').create({ ...author, date: tomorrow, name: 'Futura' }), (error) => error.status === 400);
    await assert.rejects(() => vet.collection('prescriptions').create({ ...author, date: tomorrow, title: 'Futura', instructions: 'Futura' }), (error) => error.status === 400);
    await assert.rejects(() => vet.collection('medical_records').create({ ...author, date: tomorrow, title: 'Futuro', notes: 'Futuro' }), (error) => error.status === 400);
  });

  await t.test('Pagamentos e indicadores usam valores persistidos em centavos e período selecionado', async () => {
    as(reception);
    payment = await clinicService.savePayment(null, { tutor: tutor.id, date: today, amount: '10.10', status: 'Pendente' });
    assert.equal(payment.amountCents, 1010);
    payment = await clinicService.savePayment(payment.id, { tutor: tutor.id, date: today, amount: '30.30', status: 'Pago' });
    assert.equal(payment.amountCents, 3030);
    await assert.rejects(() => vet.collection('payments').getOne(payment.id), denied);
    await assert.rejects(() => vet.collection('payments').create({ tutor: tutor.id, date: today, amountCents: 500, status: 'Pago' }), denied);
    as(admin);
    const summary = financialSummary(await clinicService.payments(), await clinicService.visits(), new Date());
    assert.equal(summary.revenue, 3030);
    assert.equal(summary.pending, 0);
    assert.equal(summary.visits, 1);
    assert.equal(summary.weeks.reduce((sum, value) => sum + value, 0), 3030);
    const anotherMonth = new Date(new Date().getFullYear(), new Date().getMonth() + 1, 1);
    assert.equal(financialSummary(await clinicService.payments(), [], anotherMonth).revenue, 0);
    const tempPayment = await clinicService.savePayment(null, { tutor: tutor.id, date: today, amount: '15.00', status: 'Pendente' });
    as(vet);
    await assert.rejects(() => clinicService.deletePayment(tempPayment.id), denied);
    as(reception);
    await clinicService.deletePayment(tempPayment.id);
    await assert.rejects(() => reception.collection('payments').getOne(tempPayment.id), (error) => error.status === 404);
  });

  const nextAppointment = async () => (await clinicService.appointments(tomorrow, tomorrow))
    .find((record) => record.animal === animal.id && record.status === 'Agendada');

  await t.test('REQ 16 — Notificação chega ao tutor pela consulta ou pela vacina e registra quem enviou', async () => {
    as(reception);
    tutor = await clinicService.saveTutor(tutor.id, { ...tutor, email: 'tutor.integracao@vetcare.test' });
    const appointment = await nextAppointment();
    assert.ok(appointment);
    // Campos derivados enviados pelo cliente são ignorados: o backend os preenche a partir da consulta.
    const created = await reception.collection('notifications').create({
      kind: 'Consulta', appointment: appointment.id, message: '  Lembrete da consulta  ',
      tutor: 'tutorforjado123', animal: 'animalforjado12', referenceDate: '2000-01-01', recipientEmail: 'outro@vetcare.test',
      status: 'Enviada', sentBy: admin.authStore.record.id, sentByName: 'Forjado',
    });
    assert.deepEqual(
      [created.tutor, created.animal, created.referenceDate, created.recipientEmail, created.message, created.status, created.sentBy, created.sentByName],
      [tutor.id, animal.id, tomorrow, 'tutor.integracao@vetcare.test', 'Lembrete da consulta', 'Registrada', reception.authStore.record.id, reception.authStore.record.name],
    );
    const vaccineNotice = await clinicService.notify({ kind: 'Vacinação', vaccination: vaccine.id, message: 'Lembrete da vacina' });
    assert.deepEqual([vaccineNotice.animal, vaccineNotice.tutor, vaccineNotice.referenceDate, vaccineNotice.appointment],
      [animal.id, tutor.id, vaccine.nextDate || today, '']);
    assert.match(notificationOutcome(vaccineNotice, '(71) 98888-8888'), /envio de e-mail não está configurado/);

    const invalid = (field, code) => (error) => error.status === 400 && error.response?.data?.[field]?.code === code;
    const canceled = (await clinicService.appointments(tomorrow, tomorrow)).find((record) => record.status === 'Cancelada');
    const canceledError = await clinicService.notify({ kind: 'Consulta', appointment: canceled.id, message: 'Lembrete' }).catch((error) => error);
    assert.ok(invalid('appointment', 'appointment_canceled')(canceledError));
    assert.equal(getErrorMessage(canceledError), 'Consulta: A consulta foi cancelada.');
    await assert.rejects(() => clinicService.notify({ kind: 'Consulta', appointment: '', message: 'Lembrete' }), invalid('appointment', 'validation_required'));
    await assert.rejects(() => clinicService.notify({ kind: 'Vacinação', vaccination: appointment.id, message: 'Lembrete' }), invalid('vaccination', 'validation_required'));
    await assert.rejects(() => clinicService.notify({ kind: 'Consulta', appointment: appointment.id, message: '   ' }), invalid('message', 'validation_required'));
    await assert.rejects(() => reception.collection('notifications').create({ kind: 'Outro', message: 'Lembrete' }), invalid('kind', 'validation_invalid_value'));
    as(vet);
    const singleDose = await clinicService.saveClinical('vaccinations', null, { animal: animal.id, veterinarian: vet.authStore.record.id, date: today, name: 'Dose única', nextDate: '' });
    as(reception);
    await assert.rejects(() => clinicService.notify({ kind: 'Vacinação', vaccination: singleDose.id, message: 'Lembrete' }), invalid('vaccination', 'no_next_date'));

    // RBAC (docs/RBAC.md): administração e recepção executam; veterinário e anônimo não acessam.
    as(admin);
    const listed = (await clinicService.notifications()).find((record) => record.id === created.id);
    assert.deepEqual([listed.expand.tutor.id, listed.expand.animal.id], [tutor.id, animal.id]);
    assert.equal((await clinicService.notify({ kind: 'Consulta', appointment: appointment.id, message: 'Lembrete da administração' })).sentBy, admin.authStore.record.id);
    await assert.rejects(() => admin.collection('notifications').update(created.id, { message: 'Alterada' }), denied);
    await assert.rejects(() => admin.collection('notifications').delete(created.id), denied);
    as(vet);
    await assert.rejects(() => clinicService.notify({ kind: 'Consulta', appointment: appointment.id, message: 'Indevida' }), denied);
    assert.equal((await clinicService.notifications()).length, 0);
    await assert.rejects(() => vet.collection('notifications').getOne(created.id), denied);
    assert.equal((await anonymous.collection('notifications').getList(1, 10)).totalItems, 0);
    await assert.rejects(() => anonymous.collection('notifications').create({ kind: 'Consulta', appointment: appointment.id, message: 'Indevida' }), denied);
  });

  await t.test('REQ 16 — Com SMTP configurado o e-mail é enviado; uma falha de envio fica registrada', async () => {
    const smtp = await startSmtpSink();
    const closed = createServer();
    await new Promise((done) => closed.listen(0, '127.0.0.1', done));
    const closedPort = closed.address().port;
    await new Promise((done) => closed.close(done));
    try {
      await superuser.settings.update({
        meta: { senderAddress: 'clinica@vetcare.test', senderName: 'VetCare' },
        smtp: { enabled: true, host: '127.0.0.1', port: smtp.port, tls: false },
      });
      as(reception);
      const appointment = await nextAppointment();
      const sent = await clinicService.notify({ kind: 'Consulta', appointment: appointment.id, message: 'Lembrete enviado por email' });
      assert.equal(sent.status, 'Enviada');
      assert.equal(smtp.messages.length, 1);
      assert.match(smtp.messages[0], /tutor\.integracao@vetcare\.test/);
      assert.match(smtp.messages[0], /Lembrete de consulta - VetCare/);
      assert.match(smtp.messages[0], /Lembrete enviado por email/);
      assert.equal(notificationOutcome(sent, ''), 'E-mail enviado para tutor.integracao@vetcare.test.');

      await superuser.settings.update({ smtp: { enabled: true, host: '127.0.0.1', port: closedPort, tls: false } });
      const failed = await clinicService.notify({ kind: 'Consulta', appointment: appointment.id, message: 'Lembrete sem servidor' });
      assert.equal(failed.status, 'Falha');
      assert.match(notificationOutcome(failed, '(71) 98888-8888'), /falhou.*\(71\) 98888-8888/);
    } finally {
      await superuser.settings.update({ smtp: { enabled: false } });
      await smtp.close();
    }
  });

  await t.test('REQ 17 — Cada perfil monta só os relatórios que o RBAC permite, com dados reais do período', async () => {
    const start = shiftDays(-30);
    const end = tomorrow;
    as(admin);
    const [tutors, animals, appointments, records, vaccinations, payments] = await Promise.all([
      clinicService.tutors(), clinicService.animals(), clinicService.appointments(start, end),
      clinicService.medicalRecordsByPeriod(start, end), clinicService.vaccinationsByPeriod(start, end), clinicService.paymentsByPeriod(start, end),
    ]);
    const general = buildGeneralReport({ start, end, tutors, animals, appointments, records, vaccinations, payments });
    assert.deepEqual([general.summary.received, general.summary.pending], [3030, 0]);
    assert.equal(general.summary.visits, records.length);
    assert.ok(general.summary.visits >= 1 && general.summary.vaccines >= 1);
    assert.equal(general.summary.scheduled + general.summary.canceled, appointments.length);
    assert.equal(records[0].expand.animal.expand.tutor.id, tutor.id);
    const financial = buildFinancialReport({ start, end, payments, visits: await clinicService.medicalRecordsByPeriod(start, end, { fields: 'id,date' }) });
    assert.deepEqual(financial.summary, { received: 3030, pending: 0, visits: records.length, payments: payments.length });

    // Recepção: relatório operacional; não lê atendimentos.
    as(reception);
    const operational = buildOperationalReport({ start, end, appointments: await clinicService.appointments(start, end) });
    assert.equal(operational.summary.total, appointments.length);
    assert.deepEqual(await clinicService.medicalRecordsByPeriod(start, end), []);
    // Veterinário: relatório clínico; não lê pagamentos.
    as(vet);
    const clinical = buildClinicalReport({
      start, end, records: await clinicService.medicalRecordsByPeriod(start, end),
      vaccinations: await clinicService.vaccinationsByPeriod(start, end), animals: await clinicService.animals(),
    });
    assert.equal(clinical.summary.visits, records.length);
    assert.equal(clinical.summary.vaccines, vaccinations.length);
    assert.deepEqual(await clinicService.paymentsByPeriod(start, end), []);
  });

  await t.test('Acesso anônimo não expõe dados nem permite escrita', async () => {
    assert.equal((await anonymous.collection('animals').getList(1, 10)).totalItems, 0);
    await assert.rejects(() => anonymous.collection('tutors').create({ name: 'Indevido' }), denied);
  });

  await t.test('Rotas revalidam sessão e direcionam cada perfil para uma rota existente', async () => {
    as(admin);
    await assert.rejects(() => guestLoader(), (response) => response.headers?.get('Location') === '/financeiro');
    as(reception);
    await assert.rejects(() => requireRole(['administracao'])(), (response) => response.headers?.get('Location') === '/agenda');
    as(vet);
    assert.equal(await requireRole(['veterinario'])(), null);
  });

  await t.test('Perfil alterado e conta excluída são reconhecidos na revalidação', async () => {
    as(admin);
    const user = await userService.createUser({ name: 'Sessão teste', email: 'session@example.test', role: 'recepcao', password: 'session12345', passwordConfirm: 'session12345' });
    await authService.login({ email: user.email, password: 'session12345' });
    await admin.collection('users').update(user.id, { role: 'veterinario' });
    assert.equal((await authService.refresh()).role, 'veterinario');
    await admin.collection('users').delete(user.id);
    assert.equal(await authService.refresh(), null);
    assert.equal(pb.authStore.isValid, false);
    pb.authStore.save('token-invalido', user);
    assert.equal(await authService.refresh(), null);
  });

  await t.test('Erro de rede é distinguido de sessão inválida e não apaga uma sessão válida', async () => {
    as(admin);
    pb.baseURL = 'http://127.0.0.1:1';
    try {
      await assert.rejects(() => authService.refresh(), (error) => {
        assert.equal(error.status, 0);
        assert.match(getErrorMessage(error), /conectar ao servidor/);
        return true;
      });
      assert.equal(pb.authStore.isValid, true);
    } finally { pb.baseURL = url; }
  });

  await t.test('Dados sobrevivem ao reinício completo do backend', async () => {
    const appointments = (await admin.collection('appointments').getFullList()).length;
    const notifications = (await admin.collection('notifications').getFullList()).length;
    await stop();
    await start();
    const independent = new PocketBase(url);
    await independent.collection('users').authWithPassword('adm.lucio@vetcare.com', 'lucio123456');
    assert.equal((await independent.collection('tutors').getOne(tutor.id)).cpf, '39053344705');
    assert.equal((await independent.collection('animals').getOne(animal.id)).name, 'Animal atualizado');
    assert.equal((await independent.collection('payments').getOne(payment.id)).amountCents, 3030);
    const persistedVisit = await independent.collection('medical_records').getOne(visit.id);
    assert.deepEqual(
      [persistedVisit.title, persistedVisit.diagnosis, persistedVisit.procedures, persistedVisit.notes],
      ['Consulta atualizada', 'Otite externa em remissão', 'Reavaliação otoscópica', 'Observações atualizadas.'],
    );
    assert.equal((await independent.collection('vaccinations').getOne(vaccine.id)).name, 'Vacina atualizada');
    assert.equal((await independent.collection('prescriptions').getOne(prescription.id)).active, false);
    assert.equal((await independent.collection('appointments').getFullList()).length, appointments);
    assert.equal((await independent.collection('notifications').getFullList()).length, notifications);
  });
});

test('REQ 04 — Máscaras e validações de CPF e telefone no frontend', () => {
  assert.equal(onlyDigits('(71) 9.87-65'), '7198765');
  assert.equal(formatCpf('52998224725'), '529.982.247-25');
  assert.equal(formatCpf('5299'), '529.9');
  assert.equal(formatCpf('529.982.247-2599'), '529.982.247-25');
  assert.equal(formatPhone('71987654321'), '(71) 98765-4321');
  assert.equal(formatPhone('7133334444'), '(71) 3333-4444');
  assert.equal(formatPhone('719'), '(71) 9');
  assert.equal(formatPhone(''), '');
  assert.ok(isValidCpf('529.982.247-25'));
  for (const cpf of ['529.982.247-24', '111.111.111-11', '1234', '']) assert.ok(!isValidCpf(cpf), cpf);
  assert.ok(isValidPhone('(71) 98765-4321'));
  assert.ok(isValidPhone('(71) 3333-4444'));
  for (const phone of ['(71) 8765-432', '(01) 98765-4321', '(71) 88765-4321', '']) assert.ok(!isValidPhone(phone), phone);
});

test('REQ 06 — Normalização e validação do CRMV no frontend', () => {
  assert.equal(normalizeCrmv('crmv-ba 1234'), 'CRMV-BA 1234');
  assert.equal(normalizeCrmv('BA 01234'), 'CRMV-BA 1234');
  assert.equal(normalizeCrmv('1234/sp'), 'CRMV-SP 1234');
  assert.equal(normalizeCrmv(' CRMV/RJ-56 '), 'CRMV-RJ 56');
  for (const crmv of ['CRMV-BA 1234', 'sp 1', 'DF 123456']) assert.ok(isValidCrmv(crmv), crmv);
  for (const crmv of ['CRMV-XX 1234', 'BA 1234567', 'BA', '1234', 'BA 0', '']) assert.ok(!isValidCrmv(crmv), crmv);
});

test('REQ 16 — Textos-padrão dos lembretes e resultado exibido à recepção', () => {
  assert.equal(
    appointmentMessage({ tutorName: 'Marina', animalName: 'Thor', date: '2026-12-03', time: '10:00', type: 'Consulta', veterinarianName: 'Dra. Emily' }),
    'Olá, Marina! Lembramos que Thor tem atendimento agendado (Consulta) para 03/12/2026 às 10:00 com Dra. Emily na clínica VetCare. Em caso de imprevisto, entre em contato para remarcar.',
  );
  assert.match(vaccinationMessage({ tutorName: 'Marina', animalName: 'Thor', vaccineName: 'V10', nextDate: '2026-12-10', today: '2026-12-01' }), /V10 de Thor está prevista para 10\/12\/2026/);
  assert.match(vaccinationMessage({ tutorName: 'Marina', animalName: 'Thor', vaccineName: 'V10', nextDate: '2026-11-10', today: '2026-12-01' }), /estava prevista para 10\/11\/2026/);
  assert.match(notificationOutcome({ status: 'Registrada', recipientEmail: '' }, '(71) 3333-4444'), /não tem e-mail cadastrado\. Avise o tutor pelo telefone \(71\) 3333-4444/);
});

test('REQ 17 — Relatórios filtram o período, somam os totais e neutralizam fórmulas no CSV', () => {
  assert.equal(csvCell('=HYPERLINK("x")'), '"\'=HYPERLINK(""x"")"');
  for (const value of ['+1', '-1', '@SUM(A1)', '\tx', '\rx']) assert.ok(csvCell(value).startsWith('"\''), value);
  assert.deepEqual([csvCell(null), csvCell(undefined), csvCell(12), csvCell('Thor')], ['""', '""', '"12"', '"Thor"']);
  assert.equal(toCsv([['a', 'b'], ['c']]), '"a";"b"\r\n"c"');

  const start = '2026-11-01';
  const end = '2026-11-30';
  const vet = { name: 'Dra. Emily' };
  const appointments = [
    { date: '2026-11-03', time: '10:00', status: 'Agendada', type: 'Consulta', expand: { veterinarian: vet, animal: { name: 'Thor' }, tutor: { name: 'Marina' } } },
    { date: '2026-11-03', time: '09:00', status: 'Cancelada', type: 'Retorno', expand: { veterinarian: vet, animal: { name: 'Mel' }, tutor: { name: '=cmd' } } },
    { date: '2026-12-01', time: '09:00', status: 'Agendada', type: 'Consulta', expand: { veterinarian: vet } },
  ];
  const operational = buildOperationalReport({ start, end, appointments });
  assert.equal(operational.filename, 'relatorio-operacional-2026-11-01-a-2026-11-30.csv');
  assert.deepEqual(operational.summary, { scheduled: 1, canceled: 1, total: 2 });
  assert.deepEqual(operational.rows.slice(0, 2), [['Relatório operacional'], ['Período', '01/11/2026 a 30/11/2026']]);
  assert.deepEqual(operational.rows.find((row) => row[0] === 'Dra. Emily'), ['Dra. Emily', 1, 1]);
  assert.deepEqual(operational.rows.at(-2), ['03/11/2026', '09:00', 'Dra. Emily', 'Mel', '=cmd', 'Retorno', 'Cancelada']);
  assert.match(toCsv(operational.rows), /"'=cmd"/);

  const payments = [
    { date: '2026-11-05', amountCents: 1010, status: 'Pago', expand: { tutor: { name: 'Marina' } } },
    { date: '2026-11-06', amountCents: 500, status: 'Pendente', expand: { tutor: { name: 'Rita' } } },
    { date: '2026-10-31', amountCents: 999, status: 'Pago', expand: { tutor: { name: 'Fora' } } },
  ];
  const financial = buildFinancialReport({ start, end, payments, visits: [{ date: '2026-11-02' }, { date: '2026-12-02' }] });
  assert.deepEqual(financial.summary, { received: 1010, pending: 500, visits: 1, payments: 2 });
  assert.deepEqual(financial.rows.find((row) => row[0] === 'Receita recebida (R$)'), ['Receita recebida (R$)', '10,10']);
  assert.deepEqual(financial.rows.at(-1), ['06/11/2026', 'Rita', '5,00', 'Pendente']);

  const records = [{ date: '2026-11-02', title: 'Consulta', notes: 'Sem alterações', expand: { animal: { name: 'Thor', expand: { tutor: { name: 'Marina' } } }, veterinarian: vet } }];
  const vaccinations = [{ date: '2026-11-10', name: 'V10', nextDate: '2027-11-10', expand: { animal: { name: 'Thor' }, veterinarian: vet } }];
  const animals = [
    { species: 'Cão', active: true, created: '2026-11-04 12:00:00.000Z' },
    { species: 'Gato', active: false, created: '2026-01-01 12:00:00.000Z' },
    { species: 'Cão', active: true, created: '2026-10-01 12:00:00.000Z' },
  ];
  const clinical = buildClinicalReport({ start, end, records, vaccinations, animals });
  assert.deepEqual(clinical.summary, { visits: 1, vaccines: 1, animals: 3 });
  for (const row of [['Animais ativos', 2], ['Animais cadastrados no período', 1], ['Cão', 2], ['Gato', 1]]) {
    assert.ok(clinical.rows.some((candidate) => candidate[0] === row[0] && candidate[1] === row[1]), row[0]);
  }
  assert.deepEqual(clinical.rows.at(-1), ['10/11/2026', 'Thor', 'V10', '10/11/2027', 'Dra. Emily']);

  const general = buildGeneralReport({ start, end, tutors: [{}, {}], animals, appointments, records, vaccinations, payments });
  assert.deepEqual(general.summary, { scheduled: 1, canceled: 1, total: 2, visits: 1, vaccines: 1, received: 1010, pending: 500 });
  assert.deepEqual(general.rows.find((row) => row[0] === 'Tutores cadastrados'), ['Tutores cadastrados', 2]);
  assert.deepEqual(general.rows.at(-1), ['Dra. Emily', 1, 1]);
});

test('Datas locais e limites de mês não dependem de conversão UTC', () => {
  assert.equal(dateKey(new Date(2026, 0, 1)), '2026-01-01');
  assert.deepEqual(monthBounds(new Date(2026, 11, 31)), { start: '2026-12-01', end: '2027-01-01' });
});
