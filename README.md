# Internal Developer Platform (IDP)

Đồ án xây dựng cổng tự phục vụ cho lập trình viên trên nền tảng Backstage. Từ cùng một giao diện, nhóm phát triển có thể tạo ứng dụng theo mẫu, theo dõi quá trình triển khai và kiểm tra tình trạng dịch vụ.

[Báo cáo đồ án tốt nghiệp (.docx)](Bao_Cao_Do_An_Tot_Nghiep_IDP.docx) · [Mã nguồn](Platform/) · [Cấu hình Docker Compose](Platform/docker-compose.yml)

## Hai mô hình triển khai

Các mẫu ứng dụng hỗ trợ Node.js, Python và Java. Khi tạo ứng dụng, lập trình viên chọn nhóm phụ trách, hệ thống và công nghệ sử dụng. Backstage tạo kho mã nguồn kèm quy trình GitHub Actions để kiểm thử, đóng gói và đẩy image lên Docker Hub.

| Mô hình | Cách triển khai |
| --- | --- |
| [Monolithic](Platform/backstage/examples/templates/monolithic/template.yaml) | Một ứng dụng chạy trong một container Docker. Nền tảng cấp cổng trên máy chủ và triển khai qua SSH. |
| [Microservices](Platform/backstage/examples/templates/microservice/template.yaml) | Một kho mã nguồn chứa một hoặc nhiều dịch vụ. Mỗi dịch vụ có thể dùng ngôn ngữ riêng. Argo CD đồng bộ cấu hình từ kho GitOps dùng chung vào cụm K3s. |

Ví dụ, một ứng dụng quản lý đơn hàng có thể gồm dịch vụ `api` viết bằng Java và `worker` xử lý đơn hàng viết bằng Python. Ở chế độ `Auto`, mẫu Microservices cho phép truy cập `api` qua HTTP và giữ `worker` trong mạng nội bộ.

## Các thành phần chính

- [Backstage](Platform/backstage/) quản lý danh mục ứng dụng, nhóm phụ trách, mẫu khởi tạo và trạng thái triển khai.
- [Keycloak](Platform/keycloak/) xác thực người dùng qua OpenID Connect. [Vault](Platform/vault/) quản lý thông tin bí mật của ứng dụng khi chạy.
- [Prometheus, Grafana và Alertmanager](Platform/monitoring/) thu thập số liệu, hiển thị biểu đồ và gửi cảnh báo.
- [AI Ops](Platform/aiops/) sử dụng số liệu từ Prometheus và nhật ký từ Loki để hỗ trợ phân tích sự cố bằng mô hình chạy qua Ollama.

## Chạy thử cổng Backstage

Trên Linux, chuẩn bị Git, Python 3, Docker và Docker Compose v2. Các lệnh dưới đây khởi động Backstage cùng PostgreSQL, Keycloak và dịch vụ cung cấp thông tin OpenID Connect.

```bash
git clone https://github.com/xxrrx/IDP.git
cd IDP/Platform
python3 scripts/prepare-local-env.py
mkdir -p backstage/plugins
```

Script tạo `.env` từ [cấu hình mẫu](Platform/.env.example) và giữ nguyên file nếu đã có. Thư mục `backstage/plugins` cần tồn tại khi Docker dựng image, kể cả khi chưa có plugin riêng.

Khi chạy trên máy cá nhân với các cổng mặc định, đặt `portal.identity.issuer` trong [app-config.compose.yaml](Platform/backstage/app-config.compose.yaml) thành `http://localhost:8081/realms/backstage` để khớp với địa chỉ của Keycloak. Sau đó khởi động cổng dịch vụ.

```bash
docker compose config --quiet
docker compose up -d --build backstage
docker compose ps
```

Khi dịch vụ `backstage` báo `healthy`, mở [Backstage](http://localhost:7007) và đăng nhập qua [Keycloak](http://localhost:8081) bằng tài khoản `KEYCLOAK_BACKSTAGE_USER` và mật khẩu `KEYCLOAK_BACKSTAGE_PASSWORD` trong `.env`.

Để triển khai ứng dụng từ mẫu, cần cấu hình thêm GitHub, Docker Hub và đích triển khai tương ứng, gồm [máy chủ Docker](Platform/deploy/monolithic/) hoặc [K3s và Argo CD](Platform/k3s/). Giữ thông tin đăng nhập trong `.env` và không đưa file này lên Git.
