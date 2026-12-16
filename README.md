# yes-chef 공식 플러그인 마켓

yes-chef에서 **플러그인 → 공식 플러그인 마켓**을 열고 원하는 플러그인을 설치하세요. 앱이 로컬 Git으로 이 저장소의 기본 브랜치를 읽습니다. 설치 전 저장소와 버전을 확인하세요. 플러그인은 사용자 권한으로 실행됩니다.

| 플러그인 | 기능 |
| --- | --- |
| [텔레그램](plugins/telegram/README.md) | 메시지·파일 전송, 진행 상황 수정, 질문과 답변, 새 메시지 목록 |
| [슬랙](plugins/slack/README.md) | 이모지·채널 메시지로 작업 시작, 스레드 읽기, 메시지·파일 전송, 이모지·답글로 승인과 답변 받기 |

## 플러그인 개발

[플러그인 개발 가이드](docs/plugin-development.md)에서 데이터 소스와 노드를 만들고 앱에서 실행하는 방법을 설명합니다. [예제 코드](docs/example/sample-issues/index.js)와 [워크플로](docs/example/workflow.json)를 사용하면 외부 계정 없이 이슈를 골라 작업 제목을 바꿀 수 있습니다.

`plugins/<id>/index.js`에서 `export default`로 필요한 기능을 등록합니다.

| 기능 | 구현할 내용 |
| --- | --- |
| 데이터 소스 | `sources`의 `items`에서 트리거에 표시할 목록 반환 |
| 노드 | `nodes`의 `execute`에서 작업 한 단계 실행 |
| 프로필 | `profiles`의 `schema`에 계정별 설정과 시크릿 필드 정의 |

저장소 루트에서 Node.js 24 이상으로 예제의 데이터 소스와 노드를 테스트합니다.

```sh
node --test docs/example/plugin.test.mjs
```

슬랙 플러그인은 실제 슬랙에 요청하지 않고 `node --test test/slack.test.mjs`로 테스트합니다.

프로필 설정과 외부 응답을 기다리는 노드는 [텔레그램 구현](plugins/telegram/index.js)을 참고하세요.

## 배포

1. `plugins/<id>/`에 의존성을 포함한 `index.js`와 패키지 정보, 아이콘, 번역 파일을 둡니다.
2. 기존 플러그인은 [호환성](docs/plugin-development.md#버전과-호환성)을 확인하고 버전을 올립니다.
3. `node index.mjs`로 [인덱스](index.json)를 갱신하고 배포 파일과 같은 커밋으로 `main`에 반영합니다.
