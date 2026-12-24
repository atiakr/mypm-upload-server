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
대신 DNS TXT 레코드로 검증하는 DNS-01 방식을 사용합니다.
도메인 DNS를 Cloudflare에 두면 certbot이 TXT 레코드를 API로 직접 넣고 지우므로
발급과 갱신이 모두 자동입니다.

### 준비: Cloudflare API 토큰

1. 도메인의 네임서버를 Cloudflare로 옮깁니다. 이때 `with` A 레코드는
   **DNS 전용(회색 구름)** 으로 둡니다. 프록시(주황 구름)를 켜면 14000 포트로 연결되지 않습니다.
2. Cloudflare 대시보드 > 내 프로필 > API 토큰 > 토큰 생성에서 다음 권한으로 토큰을 만듭니다.
   - 권한: 영역(Zone) > DNS > 편집
   - 영역 리소스: 해당 도메인만 (예: `mypm.kr`)
3. 토큰을 파일에 저장합니다. 토큰 값은 생성 직후 한 번만 보이므로, 잃어버리면 토큰 목록에서 "롤"로 새 값을 받습니다.

```bash
mkdir -p secrets && umask 077
echo "dns_cloudflare_api_token = <토큰>" > secrets/cloudflare.ini
```

### 최초 발급

```bash
docker run --rm \
  -v "$PWD/certbot/conf:/etc/letsencrypt" \
  -v "$PWD/secrets/cloudflare.ini:/cloudflare.ini:ro" \
  certbot/dns-cloudflare certonly \
    --dns-cloudflare --dns-cloudflare-credentials /cloudflare.ini \
    --dns-cloudflare-propagation-seconds 30 \
    -d with.mypm.kr --key-type ecdsa \
    --non-interactive --agree-tos --register-unsafely-without-email
```

처음에는 `--dry-run`을 붙여 스테이징에서 먼저 확인하면 실패 횟수 제한에 걸리지 않습니다.
인증서는 `./certbot/conf/live/<도메인>/`에 저장되며 compose의 nginx가 이 경로를 읽습니다.
nginx가 이미 떠 있으면 `docker exec mypm-upload-nginx nginx -s reload`로 반영합니다.

### 자동 갱신 (cron)

인증서는 90일 유효합니다. 아래 스크립트를 매일 실행하면 만료 30일 전부터 자동 갱신합니다.

```bash
cat > renew.sh <<EOF
#!/bin/bash
cd "$PWD"
docker run --rm \\
  -v "$PWD/certbot/conf:/etc/letsencrypt" \\
  -v "$PWD/secrets/cloudflare.ini:/cloudflare.ini:ro" \\
  certbot/dns-cloudflare renew --non-interactive --quiet \\
  && docker exec mypm-upload-nginx nginx -s reload
EOF
chmod +x renew.sh
( crontab -l 2>/dev/null; echo "17 3 * * * $PWD/renew.sh >> $PWD/renew.log 2>&1" ) | crontab -
```

갱신 설정은 최초 발급 때 `certbot/conf/renewal/<도메인>.conf`에 저장되므로
`renew`에 플러그인 옵션을 다시 줄 필요는 없습니다. 동작 확인은 다음으로 합니다.
cron처럼 터미널 없이 실행하면 certbot이 갱신 전에 최대 8분을 무작위로 기다립니다.

```bash
docker run --rm -v "$PWD/certbot/conf:/etc/letsencrypt" \
  -v "$PWD/secrets/cloudflare.ini:/cloudflare.ini:ro" \
  certbot/dns-cloudflare renew --dry-run
```

> Cloudflare를 쓸 수 없으면 `certbot/certbot certonly --manual --preferred-challenges dns`로
> TXT 값을 직접 넣어 발급할 수 있습니다. 다만 90일마다 손으로 갱신해야 하고,
> 네임서버끼리 응답이 어긋나는 DNS 업체에서는 Let's Encrypt의 다중 지점 검증에서 실패하기 쉽습니다.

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
