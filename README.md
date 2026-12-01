# 🩺 Projeto Vetcare

## 💻 Como Executar o Projeto

Siga os passos abaixo para configurar e executar o ambiente de desenvolvimento localmente.

### 📋 Pré-requisitos

* [Node.js](https://nodejs.org/) (22.12 ou superior; validado com Node 24)
* [npm](https://www.npmjs.com/) (gerenciador de pacotes oficial do projeto)
* Executável do [PocketBase](https://pocketbase.io/docs/) para o seu sistema operacional

---

### 🔧 Passo a Passo

1. **Clonar o repositório e acessar a pasta:**

```sh
git clone https://github.com/DasGestirn/Projeto-Vetcare.git
cd Projeto-Vetcare
```

2. **Instalar as dependências do Frontend:**

```sh
cd client
npm install
```

3. **Configurar variáveis de ambiente do Frontend:**

Ainda na pasta `client`, crie uma cópia do arquivo `.env.example` renomeando-o para `.env`:

* Linux / macOS:

```sh
cp .env.example .env
```

* Windows:

```sh
copy .env.example .env
```

4. **Configurar o PocketBase (Backend local):**

* Baixe a versão correspondente ao seu SO no site do [PocketBase](https://pocketbase.io/docs/).
* Extraia o executável (`pocketbase` ou `pocketbase.exe`) na pasta `server` do projeto.

5. **Iniciar o banco de dados e API em um terminal na raiz do projeto:**

* Linux / macOS:

```sh
cd server
./pocketbase serve
```

* Windows:

```sh
cd server
.\pocketbase.exe serve
```

* O painel administrativo estará disponível em `http://127.0.0.1:8090/_/`.

6. **Iniciar a aplicação React em outro terminal:**

Na raiz do projeto, entre em `client` e execute o comando abaixo. Abra a URL informada pelo Vite.

```sh
cd client
npm run dev
```

---

## Integração com PocketBase

O frontend usa `VITE_POCKETBASE_URL` (padrão local: `http://127.0.0.1:8090`). O PocketBase aplica automaticamente as migrações pendentes ao executar `serve`. Reinicie um servidor já aberto depois de atualizar o projeto.

* **`1794820000_integrate_clinic.js`:** adiciona as coleções `tutors`, `animals`, `appointments`, `medical_records`, `vaccinations`, `prescriptions` e `payments`, seus relacionamentos, validações e regras de acesso conforme `docs/RBAC.md`. Os veterinários são contas da coleção `users` com perfil `veterinario`; os campos `phone` e `specialty` pertencem a essas contas. Preenche somente perfis vazios das três contas do seed histórico (`1790280115_seed_users.js`).
* **`1794830000_req04_tutor_fields.js` (REQ 04):** completa `tutors` com `cpf` (obrigatório e único), `email` e `address`, e torna `phone` obrigatório (ambos gravados apenas com dígitos).
* **`1794840000_req05_animal_sex.js` (REQ 05):** adiciona `sex` (`Macho` ou `Fêmea`, obrigatório) à coleção `animals`.
* **`1794850000_req06_veterinarian_fields.js` (REQ 06):** acrescenta `crmv` (único, no formato `CRMV-UF número`) às contas de veterinários, grava telefones somente com dígitos e restringe a edição do veterinário à própria conta sem alteração do CRMV.
* **`1794860000_req07_appointment_tutor.js` (REQ 07):** grava o `tutor` em cada consulta a partir do animal, impede duas consultas ativas para o mesmo animal no mesmo horário e protege `tutor` contra alteração durante o cancelamento.
* **`1794870000_req16_notifications.js` (REQ 16):** cria a coleção `notifications`, o histórico dos lembretes enviados aos tutores sobre consultas e vacinas. Administração e recepção consultam e registram notificações; ninguém edita nem exclui.

### Regras de Negócio no Servidor (`server/pb_hooks`)

Inicie o executável dentro de `server` para carregar tanto os hooks quanto as migrações:

* **Datas clínicas (`validateClinic.js`):** valida o formato de calendário, exige que `nextDate` (próxima dose de vacina) seja posterior ou igual à data de aplicação e bloqueia datas futuras em atendimentos (`medical_records`), vacinas (`vaccinations`) e prescrições (`prescriptions`) usando o horário da clínica (UTC−3).
* **Tutores (`tutors.pb.js`):** normaliza dados e valida dígitos verificadores do CPF, unicidade e telefone com DDD.
* **Animais (`animals.pb.js`):** normaliza nome, espécie e raça e recusa data de nascimento futura.
* **Veterinários (`veterinarians.pb.js`):** normaliza o CRMV (ex.: `ba 01234` vira `CRMV-BA 1234`) e valida UF, unicidade e telefone.
* **Consultas (`appointments.pb.js`):** preenche `tutor` automaticamente pelo animal e recusa data/horário passados (UTC−3), animal inativo e conflito de horário do veterinário ou do animal.
* **Notificações (`notifications.pb.js`):** a partir da consulta ou da vacina informada, preenche animal, tutor, data de referência e e-mail de destino, além do autor (usuário autenticado). Recusa consulta cancelada ou passada e vacina sem próxima dose. Se o SMTP estiver configurado e o tutor tiver e-mail, envia o lembrete e grava a situação `Enviada` (ou `Falha`, se o envio der erro); caso contrário, grava `Registrada`, para contato por telefone.

---

### Fluxos disponíveis

* **Autenticação e Recuperação de Senha (REQ 02 e REQ 03):** a sessão é revalidada no servidor ao abrir rotas protegidas. Logout e troca de usuário/perfil limpam os dados em memória. A recuperação de senha (`authService.requestPasswordReset`) solicita o envio de redefinição usando o e-mail preenchido na tela de login; para entrega real de e-mails em produção, configure o servidor SMTP no painel administrativo do PocketBase (`Settings → Mail settings`).
* **Usuários (REQ 01):** administrador consulta, cria, edita e exclui; a própria conta não pode ser excluída. Alterações de perfil são verificadas no backend e a edição sem senha mantém a senha anterior.
* **Tutores (REQ 04):** em **Registros → Tutores**, os três perfis cadastram, consultam (busca por nome, CPF, telefone, e-mail ou animal) e editam; apenas administração e recepção excluem. Tutores com animais ou pagamentos vinculados têm a exclusão bloqueada.
* **Animais (REQ 05):** em **Registros → Animais**, os três perfis cadastram, consultam (busca por nome, espécie, raça, sexo ou tutor) e editam; apenas administração e recepção excluem. Animais com histórico clínico podem ser **inativados** para sair do agendamento sem perder o prontuário (ADR-005).
* **Veterinários (REQ 06):** em **Registros → Veterinários**, a administração cadastra (já com conta de acesso), edita e exclui; a recepção apenas consulta; o veterinário edita somente os próprios dados (sem alterar o CRMV). Veterinários com histórico clínico não podem ser excluídos.
* **Agenda Clínica (REQ 07, REQ 08 e REQ 09):** acessível aos três perfis conforme `docs/RBAC.md`, com visualizações por **Dia**, **Semana** e **Mês** e **filtro por profissional**. Apenas animais ativos aparecem para agendamento, horários passados ficam bloqueados e consultas canceladas liberam o horário mantendo o histórico intacto.
* **Prontuários, Atendimentos, Vacinas e Prescrições (REQ 10, REQ 11, REQ 12 e REQ 13):** acessível no menu lateral aos três perfis conforme `docs/RBAC.md`. A criação e edição de atendimentos, vacinas e prescrições são exclusivas do perfil `veterinario`; administração consulta todo o prontuário em modo somente leitura e recepção consulta vacinas e prescrições (sem acesso ao histórico clínico). Prescrições contam com botão **Imprimir** para disponibilização ao tutor.
* **Pagamentos e Indicadores Financeiros (REQ 14 e REQ 15):** em **Registros → Pagamentos** (visível apenas para administração e recepção), é possível cadastrar, editar e excluir pagamentos vinculados ao tutor. Em **Financeiro** (exclusivo da administração), os indicadores exibem receita, pendências, atendimentos do mês selecionado, gráfico semanal e exportação CSV.
* **Notificações (REQ 16):** em **Notificações** (administração e recepção), a tela lista as consultas agendadas dos próximos 7 dias e as vacinas com próxima dose prevista em até 30 dias, incluindo as atrasadas, com a última notificação de cada uma. **Notificar tutor** abre a mensagem-padrão, que pode ser editada antes do envio. O histórico mostra data, tipo, destinatário, situação e quem enviou. Para o envio real de e-mails, configure o SMTP em `Settings → Mail settings` no painel do PocketBase; sem ele, as notificações ficam registradas para contato por telefone.
* **Relatórios Gerenciais (REQ 17):** em **Relatórios**, cada perfil vê os relatórios que o `docs/RBAC.md` permite e baixa um CSV do período escolhido. Administração: **Geral** (tutores, animais, consultas, atendimentos, vacinas e valores), **Financeiro**, **Operacional** e **Clínico**. Recepção: **Operacional** (consultas agendadas e canceladas, por veterinário e por tipo). Veterinário: **Clínico** (atendimentos, vacinas aplicadas e animais por espécie). Valores que começam com `=`, `+`, `-` ou `@` recebem um apóstrofo no CSV para não serem executados como fórmula na planilha.

---

### Verificações

Na pasta `client`:

```sh
npm run lint
npm run build
npm test
```

Os testes iniciam um PocketBase real em porta dinâmica com banco temporário, aplicam as migrações e verificam CRUD, relações, permissões, validações, conflito de agenda, sessão, indicadores, notificações, relatórios e persistência após reinício. Para testar o envio de e-mail, criam um superusuário no banco temporário e um servidor SMTP local de teste. Eles não alteram `server/pb_data`. O executável deve existir em `server`, ou seu caminho pode ser informado pela variável `POCKETBASE_BIN`.

Para conferir na interface, acesse com cada perfil (`adm.lucio@vetcare.com`, `rec.priscila@vetcare.com` e `vet.emily@vetcare.com`), teste os cadastros, agendamentos, registros clínicos, impressão de prescrição, pagamentos, indicadores financeiros, notificações e relatórios. As credenciais locais iniciais estão em `server/pb_migrations/1790280115_seed_users.js`.