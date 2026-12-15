# yes-chef 플러그인 개발 가이드

[이슈 예제](example/sample-issues/index.js)는 외부 서비스나 에이전트 없이 실행됩니다. 직접 트리거에서 이슈를 고르면 노드가 작업 제목을 바꾸고 다음 노드에서 쓸 값을 반환합니다.

```text
sample-issues/open       → 선택한 항목의 data = { key: "DEMO-42", summary: "검색 결과 누락" }
직접 트리거              → item.key, item.summary를 워크플로 입력에 연결
sample-issues/set-title  → input.key, input.summary를 받아 작업 제목 변경
노드 출력                → { title: "[DEMO-42] 검색 결과 누락" }
```

## 예제 실행하기

아래 명령은 마켓 저장소 루트와 macOS·Linux 셸 기준입니다. Node.js 24 이상에서 [단위 테스트](example/plugin.test.mjs)를 실행하세요. 데이터 소스가 반환한 값으로 노드를 호출하고 제목 변경 요청과 반환값을 검사합니다.

```sh
node --test docs/example/plugin.test.mjs
```

### 앱에서 확인하기

이 저장소와 같은 상위 폴더에 [yes-chef](https://github.com/argon1025/yes-chef)를 클론하고 pnpm 10.16 이상을 사용하세요. 기본 포트로 실행 중인 앱이 있다면 먼저 종료하세요. 임시 데이터 폴더를 쓰면 기존 워크플로와 프로필을 건드리지 않습니다.

**첫 번째 터미널**에서 예제를 직접 설치하고 개발 서버를 실행합니다.

```sh
export YES_CHEF_HOME="$(mktemp -d)"
echo "$YES_CHEF_HOME"
dest="$YES_CHEF_HOME/plugins/sample-issues/package"
mkdir -p "$dest"
cp -R docs/example/sample-issues/. "$dest/"
pnpm --dir ../yes-chef install --frozen-lockfile
pnpm --dir ../yes-chef dev
```

**두 번째 터미널**도 마켓 저장소 루트에서 시작합니다. 첫 번째 터미널이 출력한 경로를 넣고 [예제 워크플로](example/workflow.json)를 검증하세요.

```sh
export YES_CHEF_HOME='첫 번째 터미널이 출력한 경로'
unset YES_CHEF_API_URL
cli="$YES_CHEF_HOME/bin/yes-chef"
"$cli" plugins
"$cli" workflow validate < docs/example/workflow.json
```

1. 플러그인 목록에 `sample-issues/open`과 `sample-issues/set-title`이 있고 검증 결과의 `errors`와 `warnings`가 모두 비었는지 확인합니다.
2. `"$cli" workflow save < docs/example/workflow.json`으로 워크플로를 한 번 저장합니다.
3. [개발 화면](http://127.0.0.1:5173)에서 **이슈로 작업 제목 변경 → 직접 트리거 → 새로고침**을 누릅니다.
4. **검색 결과 누락**을 선택하면 작업 제목이 `[DEMO-42] 검색 결과 누락`으로 바뀝니다.

코드를 수정하면 두 번째 터미널에서 아래 명령으로 다시 복사한 뒤 **플러그인 → 플러그인 다시 불러오기**를 누르세요. 별도 파일로 분리한 모듈은 Node.js 캐시에 남을 수 있으니 변경이 보이지 않으면 개발 서버를 재시작하세요.

```sh
cp -R docs/example/sample-issues/. "$YES_CHEF_HOME/plugins/sample-issues/package/"
```

## 새 플러그인 만들기

마켓은 `plugins/<id>/`에 있는 패키지만 배포합니다. 예를 들어 ID를 `my-issues`로 정했다면 [예제 폴더](example/sample-issues/)를 복사하고 아래 다섯 파일을 수정하세요. 테스트와 워크플로는 패키지 밖에 둡니다.

```sh
mkdir plugins/my-issues && cp -R docs/example/sample-issues/. plugins/my-issues/
```

| 파일 | 작성할 내용 |
| --- | --- |
| [package.json](example/sample-issues/package.json) | `name`은 `yes-chef-plugin-<id>`, `type`은 `module`, `main`은 `index.js`, `yesChef.apiVersion`은 숫자 `1` |
| [index.js](example/sample-issues/index.js) | `export default` 객체에 필요한 `nodes`, `sources`, `profiles`만 선언 |
| [icon.svg](example/sample-issues/icon.svg) | `yesChef.icon`에 파일명 `icon.svg` 지정 |
| [package.nls.json](example/sample-issues/package.nls.json) | 기본 영어 문구와 마켓에 표시할 `plugin.name`, `plugin.description` |
| [package.nls.ko.json](example/sample-issues/package.nls.ko.json) | 영어 파일과 같은 키로 작성한 한국어 문구 |

- **플러그인 ID**는 `^[a-z0-9][a-z0-9_-]{0,63}$`을 따릅니다. 내장 ID `chef-core`는 사용할 수 없습니다. 다른 마켓의 ID와 겹치면 두 플러그인을 함께 설치할 수 없습니다.
- **등록 이름**에는 영문자, 숫자, `_`, `-`를 쓸 수 있습니다. 워크플로의 `use`는 `<id>/<등록 이름>`입니다.
- **화면 문구**는 이름·설명이나 스키마의 `title`에 `%field.key%`처럼 값 전체를 키로 적습니다. 실행 데이터와 `enum` 값은 번역하지 않습니다.

예제를 새 ID로 테스트하려면 패키지 이름을 `yes-chef-plugin-my-issues`로 바꾸세요. 직접 설치할 경로는 `$YES_CHEF_HOME/plugins/my-issues/package/`입니다. 워크플로도 복사해 두 `use` 값을 `my-issues/open`과 `my-issues/set-title`로 변경하세요.

### 데이터 소스와 노드 연결하기

[플러그인 API v1](https://github.com/argon1025/yes-chef/blob/develop/packages/core/src/plugins/contract.ts)의 각 정의에는 표시용 `name`이 필요합니다. 노드의 `input`, 데이터 소스의 `params`, 프로필의 `schema`는 최상위가 `type: "object"`인 JSON Schema로 작성합니다.

| 구분 | 호출 | 반환값 |
| --- | --- | --- |
| 데이터 소스 | `items({ params, profile }, ctx)` | `{ id, title?, data }` 배열 |
| 일반 노드 | `execute({ input, profile }, ctx)` | `output` 스키마에 맞는 JSON 값 |
| 응답 대기 노드 | `poll({ state, profile }, ctx)` | 대기 중이면 `{ done: false }`, 완료하면 `{ done: true, result }` |

**데이터 소스**는 트리거에 목록을 제공합니다. `id`는 새 항목 판정에 쓰이므로 같은 항목에는 조회 순서와 관계없이 같은 값을 쓰세요. 빈 ID는 허용하지 않으며 숫자 ID는 문자열로 변환하므로 `42`와 `"42"`는 중복입니다.

소스의 `output`은 항목 하나의 `data` 형식입니다. 엔진은 `item.key`처럼 `data`의 속성을 참조할 때 이 형식을 사용합니다. 외부 응답은 플러그인에서 검증하세요. 정상 조회 결과가 없으면 `[]`를 반환하고, 요청이나 응답 파싱이 실패하면 예외를 던져 이전 목록을 유지하세요.

**노드**는 작업이 시작된 뒤 실행됩니다. 엔진이 호출 전에 입력을, 호출 후에 출력을 검증합니다. `output`을 생략하면 반환값을 다음 노드에서 참조할 수 없습니다.

```js
async function execute({ input }, ctx) {
  const title = `[${input.key}] ${input.summary}`;
  await ctx.updateTask({ title });
  return { title };
}
```

`ctx.updateTask`는 화면에 보이는 작업 제목을 바꿉니다. 다음 노드에서는 [워크플로](example/workflow.json)에 지정한 노드 ID로 결과를 참조합니다. 예제에서는 `rename.title`입니다.

노드에서 작업 파일을 다룰 때는 `ctx.task.workspace`를 사용하세요. 데이터 소스에는 아직 작업이 없어 `ctx.task`와 `ctx.updateTask`를 쓸 수 없습니다. `ctx.notify({ title, body })`로 알림을 보내는 기능은 양쪽에서 쓸 수 있습니다.

### 계정 설정과 외부 응답 처리하기

- **프로필**은 `profiles.account`처럼 유형을 정의하고 노드나 소스에 `profile: 'account'`를 지정합니다. 워크플로의 `profile`에는 사용자가 저장한 프로필 ID를 넣습니다.
- **시크릿**은 프로필 스키마의 최상위 속성에 `{ "type": "string", "format": "password" }`로 선언합니다. Node.js 단독 실행이나 OS 암호화를 사용할 수 없는 환경에서는 평문으로 저장합니다.
- **중단 신호**는 `fetch(url, { signal: ctx.signal })`처럼 외부 요청에 전달합니다. 이미 처리된 요청은 취소되지 않을 수 있으므로 재실행 시 중복 처리를 고려하세요.
- **폴링**을 쓰면 `execute`가 반환한 JSON이 `poll`의 `state`로 저장됩니다. 요청 ID처럼 재개에 필요한 값만 남기세요. `pollIntervalSeconds`는 기본 5초, 최소 1초입니다.
- **공유 상태**는 플러그인별 `ctx.store`의 `get`, `set`, `delete`로 관리합니다. `store.json`은 평문입니다. 토큰은 키·값, 폴링 상태, 노드 입출력, 목록, 오류 메시지에 남기지 마세요.

[텔레그램 구현](../plugins/telegram/index.js)에서 봇 프로필 `bot`, 답변을 기다리는 `ask`, 수신 목록을 제공하는 `new-messages`를 확인할 수 있습니다. [플러그인 설명서](../plugins/telegram/README.md)에는 사용자별 수신 조건과 저장 범위를 정리했습니다.

## 마켓에 배포하기

앱은 기본 브랜치의 [index.json](../index.json)에서 목록을 읽고 패키지 파일 다섯 개의 SHA-256을 확인합니다. 설치 과정에서 모듈을 불러오므로 네트워크 요청이나 파일 쓰기는 실행 함수 안에 두세요. 앱은 의존성을 설치하거나 빌드하지 않습니다.

### 버전과 호환성

- **버전**은 `1.0.0`처럼 점으로 구분한 정수 세 개로 작성합니다. 각 숫자는 최대 9자리이며 `0` 외에는 앞에 0을 붙이지 않습니다. 설치한 버전보다 높은 버전만 업데이트할 수 있습니다.
- **업데이트 제한**은 [엔진의 호환성 검사](https://github.com/argon1025/yes-chef/blob/develop/packages/core/src/engine/plugin-policy.ts)를 따릅니다. 워크플로에서 쓰는 노드의 입력·출력과 폴링 유무, 소스의 조회 인자·출력, 프로필 유형과 스키마가 바뀌면 업데이트가 거절됩니다. 저장된 프로필의 스키마도 검사합니다.
- **규격 변경**이 필요하면 기존 이름을 유지하고 `set-title-v2`처럼 새 이름을 추가하세요. 필드의 의미나 기존 폴링 상태와 저장 데이터의 호환성은 개발자가 확인해야 합니다.

### 공식 마켓에 등록하기

[텔레그램](../plugins/telegram/)처럼 실행 가능한 `index.js`를 `plugins/<id>/`에 둡니다. 외부 패키지나 다른 소스 파일을 사용하면 의존성을 포함한 단일 ESM 파일로 먼저 번들하세요. [인덱스 생성기](../index.mjs)는 번들 작업을 하지 않습니다.

```sh
node index.mjs
git status --short
git diff -- index.json
```

새 플러그인의 ID와 버전, 번역 문구를 확인하고 배포 파일과 `index.json`을 같은 커밋으로 `main`에 반영하세요. 코드 변경이 없는 문서 수정은 인덱스를 갱신할 필요가 없습니다.

### 설치 확인하기

직접 설치한 패키지는 마켓에서 덮어쓸 수 없습니다. 별도의 빈 데이터 폴더로 앱을 시작하고 **플러그인 → 공식 플러그인 마켓**에서 새 버전을 설치하세요. 목록과 설치 시점의 커밋이 다르면 마켓을 새로고침합니다.

| 증상 | 확인할 곳 |
| --- | --- |
| 목록에 플러그인이 없음 | 기본 브랜치의 `index.json`에 해당 ID가 있는지 확인 |
| 파일이 인덱스와 일치하지 않음 | 최종 배포 파일로 인덱스를 다시 만들고 Git에 반영한 파일과 대조 |
| 모듈 로드 실패 | 배포 파일 다섯 개만으로 실행되는지, 외부 의존성이 번들에 포함됐는지 확인 |
| 업데이트 거절 | 설치 출처와 버전, 사용 중인 규격, 실행·응답 대기 중인 작업과 목록 조회 상태 확인 |
