# mcp-ad-practice
使用 .NET 練習 透過 Azure AD 來驗證 MCP Server

This repository demonstrates how to build a **.NET MCP Server** secured with **Azure AD** authentication, and how to test it locally using a **Node.js OAuth broker** that bridges [MCP Inspector](https://github.com/modelcontextprotocol/inspector) with Azure AD.

---

## 問題說明 / Problem

透過 MCP Inspector 工具測試 MCP Server 時，Inspector 會強迫 OAuth `resource` 參數的值為 MCP Server 的 URL（例如 `http://localhost:5000`）。然而 Azure AD 要求 `resource` 必須符合以下條件之一：

- `api://<client-id>` 格式
- 與 Azure AD 中已登錄的自定義網域名稱一致

在開發人員筆電上，`http://localhost:5000` 兩者皆不符合，導致無法在本機完成 Azure AD 驗證流程。

When testing an MCP Server with MCP Inspector, the inspector forces the OAuth `resource` parameter to be the MCP Server's URL (e.g. `http://localhost:5000`). Azure AD however requires `resource` to be either in `api://` format or match a domain registered in Azure AD. Because `http://localhost:5000` satisfies neither condition, local authentication is impossible.

---

## 解決方案 / Solution – Node.js OAuth Broker

`server.js` 是一個輕量的 Node.js OAuth 2.0 代理伺服器（broker），它：

1. 對 MCP Inspector 偽裝成 OAuth 授權伺服器
2. 接收 Inspector 傳入的 `/authorize` 請求並將 `resource`/`scope` 轉換為 Azure AD 所需的格式
3. 轉發請求到 Azure AD 並等待使用者完成登入
4. 將 Azure AD 的 redirect 回調（含授權碼）轉回 MCP Inspector
5. 代理 `/token` 端點，讓 Inspector 用授權碼換取真正的 Azure AD Access Token

`server.js` is a lightweight Node.js OAuth 2.0 proxy server (broker) that:

1. Presents itself as an OAuth authorization server to MCP Inspector
2. Receives `/authorize` requests from the inspector and translates `resource`/`scope` to the format Azure AD requires
3. Forwards the request to Azure AD and waits for the user to authenticate
4. Relays Azure AD's redirect callback (containing the authorization code) back to MCP Inspector
5. Proxies the `/token` endpoint so the inspector can exchange the code for a real Azure AD Access Token

```
MCP Inspector ──► broker /authorize ──► Azure AD
                                               │
MCP Inspector ◄── broker /callback  ◄── Azure AD (redirect with code)
                                               │
MCP Inspector ──► broker /token     ──► Azure AD (code → access token)
                                               │
MCP Inspector ◄─────────────────────────── access token
      │
      ▼
.NET MCP Server (validates JWT with Azure AD public keys)
```

---

## 目錄結構 / Repository Structure

```
├── server.js               # Node.js OAuth broker
├── package.json            # Node.js dependencies
├── .env.example            # Broker environment configuration template
└── McpServer/              # .NET 8 MCP Server with Azure AD JWT auth
    ├── McpServer.csproj
    ├── Program.cs
    ├── appsettings.json
    └── appsettings.Development.json
```

---

## 前置需求 / Prerequisites

- [Node.js](https://nodejs.org/) ≥ 18
- [.NET SDK](https://dotnet.microsoft.com/) 8.0
- An [Azure AD App Registration](https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade) with:
  - `http://localhost:3000/callback` added as a **Redirect URI** (type: Web)
  - A client secret generated
  - An exposed API scope (e.g. `api://<client-id>/.default`)

---

## 設定步驟 / Setup

### 1. 設定 broker 環境變數 / Configure the Broker

```bash
cp .env.example .env
```

在 `.env` 中填入 Azure AD 相關資訊：

| 變數 | 說明 |
|------|------|
| `AZURE_TENANT_ID` | Azure AD 租戶 ID |
| `AZURE_CLIENT_ID` | 應用程式 (用戶端) ID |
| `AZURE_CLIENT_SECRET` | 用戶端密碼 |
| `AZURE_API_SCOPE` | API 範圍，例如 `api://<client-id>/.default` |
| `BROKER_PORT` | Broker 監聽的連接埠（預設 `3000`） |

### 2. 設定 .NET MCP Server / Configure the .NET Server

Edit `McpServer/appsettings.json` and replace the placeholder values:

```json
{
  "AzureAd": {
    "TenantId": "YOUR_TENANT_ID",
    "ClientId": "YOUR_CLIENT_ID",
    "Audience": "api://YOUR_CLIENT_ID"
  }
}
```

---

## 啟動說明 / Running Locally

### 啟動 broker（Terminal 1）

```bash
npm install
npm start
```

You should see:

```
╔══════════════════════════════════════════════════════════╗
║        Azure AD OAuth Broker for MCP Inspector           ║
╠══════════════════════════════════════════════════════════╣
║  Listening on : http://localhost:3000                    ║
║  Discovery    : http://localhost:3000/.well-known/...    ║
║  Authorize    : http://localhost:3000/authorize          ║
║  Token        : http://localhost:3000/token              ║
║  Callback     : http://localhost:3000/callback           ║
╚══════════════════════════════════════════════════════════╝
```

### 啟動 .NET MCP Server（Terminal 2）

```bash
cd McpServer
dotnet run
```

The server listens on `http://localhost:5000` and exposes the MCP endpoint at `http://localhost:5000/mcp`.

### 使用 MCP Inspector 測試 / Testing with MCP Inspector

1. Open MCP Inspector (e.g. `npx @modelcontextprotocol/inspector`)
2. Connect to: `http://localhost:5000/mcp`  (transport: **Streamable HTTP**)
3. When prompted for OAuth, set the **Authorization Server** to `http://localhost:3000`
4. Complete the Azure AD login flow in the browser
5. MCP Inspector receives a valid Access Token and can now call the protected MCP tools

---

## MCP 工具範例 / Available MCP Tools

The sample server exposes two tools for demonstration:

| Tool | Description |
|------|-------------|
| `Echo` | Echoes back the provided `message` |
| `GetServerTime` | Returns the current server UTC time |

---

## 注意事項 / Notes

- The broker stores OAuth `state` entries in memory. It is **intended for local development only** and should not be deployed to production.
- State entries expire after 10 minutes.
- For production, authenticate directly against Azure AD without the broker.

