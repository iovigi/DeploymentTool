# Деплой на DeploymentTool с Claude Code

Този runbook е за инсталиране или обновяване на самия **DeploymentTool** на Windows Server с IIS. Dashboard, REST API и MCP се обслужват от един IIS сайт. Worker-ът работи като отделна Windows услуга на същия сървър.

Подай на Claude Code следната задача от checkout-а на проекта:

> Прочети `deploy.md` и следвай стъпките за първа инсталация или обновяване на DeploymentTool. Използвай разрешената Windows PowerShell сесия към целевия сървър. Потвърди кой сървър, IIS сайт, application pool, Windows услуга и Git commit ще използваш. Върни резултатите от проверките след деплоя.

## 1. Провери целта и версията

1. Работи в Windows PowerShell 5.1 на сървъра или през вече конфигуриран WinRM, SSH или друг разрешен административен канал. Ако достъпът липсва или целта е неясна, поискай канала или липсващите параметри. Изпълнявай командите само на потвърдената машина.
2. Установи дали DeploymentTool вече работи. Запиши името на машината, директорията, IIS сайта, application pool-а, HTTPS адреса, worker услугата и пътя до конфигурацията ѝ. За съществуваща инсталация използвай реалните имена и директории. Примерните стойности по-долу са за замяна.
3. Провери избрания commit от `main` в [GitHub Actions](https://github.com/iovigi/DeploymentTool/actions). Използвай пълния SHA на одобрената версия с успешно изпълнен **Windows IIS smoke test** и го фиксирай за целия деплой.
4. Провери 64-битов Node.js 22 или по-нов, Git, IIS 10 с IIS Management Scripts and Tools, IIS URL Rewrite и iisnode, съвместим с архитектурата на Node.js. Провери достъпа до автентикиран MongoDB 6+ от dashboard-а и worker-а. За MongoDB на друга машина използвай TLS.
5. Вземи нужните тайни от одобрено хранилище или от локалния администратор. Пази ги в защитените файлове или в процесната среда. В Git, чата и отчета записвай само имената на настройките и резултатите от проверките.

## 2. Първа инсталация

### Приложение и конфигурация

Клонирай в отделна директория извън корена на управляваните IIS сайтове. В едно и също PowerShell изпълнение проверявай `$LASTEXITCODE` след всяка native команда и спри при грешка.

```powershell
$installDir = 'C:\Apps\DeploymentTool'
$releaseSha = '<одобреният пълен Git SHA>'
git clone https://github.com/iovigi/DeploymentTool.git $installDir
if ($LASTEXITCODE -ne 0) { throw 'git clone failed' }
Set-Location -LiteralPath $installDir
git checkout --detach $releaseSha
if ($LASTEXITCODE -ne 0) { throw 'git checkout failed' }
npm.cmd ci --omit=dev
if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' }
```

Създай `.env` по [шаблона](.env.example). Задай `MONGODB_URI`, `JWT_SECRET`, `VAULT_KEY` и `PUBLIC_ORIGIN` с точния HTTPS адрес без завършваща наклонена черта. Генерирай отделни случайни стойности за JWT и Vault. Vault ключът е 64 шестнадесетични символа и се архивира отделно от MongoDB. IIS подава `PORT` като named pipe. Остави `AUTH_ALLOW_INSECURE_LOOPBACK=false` в production.

Създай защитен `C:\ProgramData\DeploymentTool\worker.env`. Настрой същата база и същия `VAULT_KEY`, отделния локален `IIS_SITES_ROOT`, реалните имена на dashboard сайта и пула в `IIS_PROTECTED_SITES` и `IIS_PROTECTED_POOLS`, както и `IIS_HEALTH_URL` и `IIS_HEALTH_HOST`. Подай адрес на loopback, завършващ на `/healthz`, и binding, който връща HTTP 200 директно. При HTTPS името и довереният сертификат трябва да отговарят на проверката на worker-а. За локален HTTP probe използвай binding, ограничен до loopback. Остави `ALLOW_IIS_RESTART` и `ALLOW_HOSTS_MANAGEMENT` изключени, докато тези функции бъдат изрично поискани. [Пълен списък на настройките](README.md#configuration)

### IIS и Windows услуга

1. Създай отделен IIS сайт с физически път към checkout-а и собствен pool с **No Managed Code** и **ApplicationPoolIdentity**. Използвай включения [web.config](web.config), HTTPS binding с реалния hostname и доверен сертификат. Провери за конфликт с текущи bindings. Дай на pool identity права за четене на приложението и неговия `.env`. Дай права за запис в checkout-а и конфигурацията само на доверените администратори.
2. Създай първия супер администратор с `npm.cmd run init-admin` от checkout-а. Подай `ADMIN_USERNAME` и `ADMIN_PASSWORD` през защитената локална процесна среда. Изчисти bootstrap паролата след изпълнение. Провери входа през HTTPS.
3. Постави доверен WinSW executable в checkout-а като `DeploymentTool.Worker.exe` и копие на [конфигурацията](scripts/windows/DeploymentTool.Worker.xml) като `DeploymentTool.Worker.xml`. Провери пътя до `node.exe`, пътя до `worker.env` и директорията за логове. От административна PowerShell сесия изпълни `& .\DeploymentTool.Worker.exe install` и провери exit code.
4. В Windows Services задай отделната service identity с **Log on as a service**. Тя има нужда от достъп до worker конфигурацията и логовете и от правата за конкретните IIS операции. Дай ѝ запис в управлявания корен, а на управляваните IIS pools дай само нужния достъп до собствените им директории. Стартирай реалната услуга с `Start-Service -Name 'DeploymentToolWorker'` при стандартния ID от WinSW. Дръж един worker за тази база и IIS инстанция.

## 3. Обновяване на съществуваща инсталация

1. Запиши текущия commit с `git rev-parse HEAD`. Провери `git status --short` и запази локалните промени. При локално редактирани файлове, които засягат обновяването, първо уточни как да бъдат запазени.
2. Преди прозореца за поддръжка направи проверими резервни копия на MongoDB, IIS конфигурацията и локалните настройки на dashboard-а и worker-а. Пази Vault ключа отделно и запази съществуващите Vault и JWT ключове при обновяване. Свали версията предварително с `git fetch origin main`.
3. В прозореца за поддръжка спри подаването на нови jobs и изчакай активните деплойвания и worker jobs да приключат. Спри само услугата на DeploymentTool и неговия IIS pool, след като потвърдиш, че pool-ът е отделен.
4. В checkout-а превключи на одобрения SHA и инсталирай зависимостите. По-долу стойностите на `$workerService`, `$dashboardPool` и `$releaseSha` трябва вече да са зададени с потвърдените данни.

```powershell
$ErrorActionPreference = 'Stop'
Import-Module WebAdministration
Stop-Service -Name $workerService
Stop-WebAppPool -Name $dashboardPool
git checkout --detach $releaseSha
if ($LASTEXITCODE -ne 0) { throw 'git checkout failed' }
npm.cmd ci --omit=dev
if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' }
Start-WebAppPool -Name $dashboardPool
Start-Service -Name $workerService
```

При надграждане от версия преди ролята `superadmin` използвай `npm.cmd run init-admin` с избрания съществуващ администратор и нова парола. След това задай достъпа на останалите акаунти в **Users**. При обичайно обновяване с работещ супер администратор пропусни bootstrap-а. [Права и надграждане](README.md#users-roles-and-project-access)

## 4. Провери резултата

- Провери `GET https://<dashboard-host>/healthz` през реалния HTTPS адрес с валидиране на TLS. Очаквай HTTP 200 и header `X-DeploymentTool-Health: ready`. Провери същия endpoint от сървъра с loopback URL и Host header-а на worker-а.
- Провери входа в dashboard-а и `GET /api/auth/me` с Bearer токен от `POST /api/auth/login`. Ако MCP е нужен, изпълни `tools/list` през `/mcp` с разрешения акаунт. В отчета посочи HTTP резултата без токен или парола.
- Провери, че Windows услугата е `Running` и **Server** показва прясна проба и успешна локална проверка. Ако статусът е стар, дай време за следващото измерване и прегледай WinSW логовете, Windows Event Viewer и настройките на worker-а.
- Накрая отчети сървъра, стария и новия SHA, адреса, състоянието на worker-а и резултатите от проверките. Посочи конкретната стъпка и грешка, ако деплоят е спрян.

## 5. Връщане на предишната версия

Ако приложението, входът или worker-ът се провалят след обновяване, спри само worker услугата и pool-а на DeploymentTool. Върни checkout-а към записания предишен SHA, изпълни `npm.cmd ci --omit=dev`, стартирай същия pool и услуга и повтори проверките. Възстановявай IIS или локална конфигурация само за променените настройки. Възстановяването на MongoDB може да загуби записи след архива и изисква отделно одобрение от администратора. При прекъснат job провери състоянието на засегнатия сайт, преди да го пуснеш отново.

## Ако задачата е деплой на проект през вече работещ DeploymentTool

Провери регистрирания сайт, одобрения Git commit и правата на оператора. Използвай **Sites → Deploy**, `POST /api/deployments` с `siteId` и `gitRef` или MCP `deploy_site`. Запиши върнатия deployment ID и следи `GET /api/deployments/:id` или MCP `get_deployment` до краен статус. Потвърди `success`, очаквания `resolvedCommit` и отговора на сайта през неговия URL. За автоматично деплойване след CI виж [GitHub Actions тригерите](README.md#github-actions-triggers).

### Сайт с release pipeline

Ако сайтът има [release pipeline](README.md#release-pipelines), избери branch и по желание commit. В dashboard-а използвай **Sites → Deploy**. През REST подай `{ "siteId", "branch", "commit" }`. През MCP първо извикай `list_site_commits`, после `deploy_site` с `branch` и `commit`. Worker-ът изгражда нова release директория, превключва IIS, проверява health и при грешка връща предишната версия. В отчета посочи `resolvedCommit`, `releasePath` и дали има `rolledBack`.

Нов сайт се настройва локално от администратор с `npm run pipeline -- new`, `register`, `credential` и `check`. Pipeline файловете са в `%ProgramData%\DeploymentTool\pipelines` и не се записват в Git, защото съдържат пътища и стъпки за конкретния сървър. От конзолата на сървъра деплой се пуска с `npm run pipeline -- deploy --site <име> --branch <branch>`.
