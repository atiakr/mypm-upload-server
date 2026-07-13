# HTTPS 일체형 배포 (nginx 포함)

nginx 설정이나 certbot을 몰라도 되도록, 업로드 서버 + nginx(TLS 종단)를
docker compose 하나로 띄우는 번들입니다. 사내서버에 Docker만 있으면 됩니다.

전제 (예: `with.mypm.kr` → 회사 IP `121.66.14.43`, 포트 `14000`):

- DNS A 레코드: `with.mypm.kr` → `121.66.14.43`
- 회사 라우터: 외부 `14000` → 사내서버 `14000` 포트포워딩

## 1) 파일 받기

```bash
mkdir -p upload-server && cd upload-server
BASE=https://raw.githubusercontent.com/atiakr/mypm-upload-server/main/deploy/https
curl -fsSLO $BASE/docker-compose.yml
curl -fsSL  $BASE/.env.example -o .env
mkdir -p nginx/templates
curl -fsSL  $BASE/nginx/templates/upload.conf.template -o nginx/templates/upload.conf.template
```

`.env`에서 `DOMAIN`, `PUBLIC_PORT`, `UPLOAD_SECRET`을 수정합니다.
(`PUBLIC_BASE_URL`은 DOMAIN/PUBLIC_PORT로 자동 구성되므로 따로 쓸 필요 없음)

## 2) 인증서 발급 (DNS-01, 80 포트 불필요)

Let's Encrypt HTTP-01은 80 포트가 필요해서 포트포워딩 환경에선 못 씁니다.
대신 DNS TXT 레코드로 검증하는 DNS-01 방식을 사용합니다:

```bash
docker run --rm -it -v "$PWD/certbot/conf:/etc/letsencrypt" certbot/certbot certonly \
  --manual --preferred-challenges dns \
  -d with.mypm.kr \
  --agree-tos --register-unsafely-without-email
```

실행하면 `_acme-challenge.with.mypm.kr`에 넣을 TXT 값이 출력됩니다.
**DNS 관리 페이지에 그 TXT 레코드를 추가하고, 전파를 1~2분 기다린 뒤 Enter**를
누르면 발급됩니다. 인증서는 `./certbot/conf/live/<도메인>/`에 저장되며
compose의 nginx가 이 경로를 읽습니다.

> 갱신: 인증서는 90일 유효입니다. 만료 전에 위 명령을 다시 실행(TXT 값만 갱신)하고
> `docker compose restart nginx` 하면 됩니다. DNS 제공자가 API를 지원하면
> (Cloudflare 등) certbot DNS 플러그인으로 완전 자동화할 수 있습니다.

## 3) 실행 & 확인

```bash
docker compose pull && docker compose up -d

# 사내서버에서
curl -sk https://localhost:14000/health
# 외부(사무실 밖 네트워크)에서
curl -s https://with.mypm.kr:14000/health
```

## 4) MyPM에 등록

조직 설정 > 디스코드 연동 > 외부 업로드 서버:

```
https://with.mypm.kr:14000/mypm/upload/<UPLOAD_SECRET>
```

## 구조

```
브라우저 ── https://with.mypm.kr:14000 ──▶ 라우터(포트포워딩)
             ──▶ 사내서버 nginx 컨테이너(TLS 종단, 14000)
                  ──▶ upload-server 컨테이너(HTTP, 9000 — 외부 미노출)
```
