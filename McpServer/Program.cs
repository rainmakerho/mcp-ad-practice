using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.IdentityModel.Tokens;
using ModelContextProtocol.Server;
using System.ComponentModel;

var builder = WebApplication.CreateBuilder(args);

// ── Azure AD JWT Bearer Authentication ────────────────────────────────────────
var azureAd = builder.Configuration.GetSection("AzureAd");

builder.Services
    .AddAuthentication(JwtBearerDefaults.AuthenticationScheme)
    .AddJwtBearer(options =>
    {
        // Authority is the Azure AD tenant endpoint; tokens are validated
        // against this issuer's OIDC discovery document.
        options.Authority = $"https://login.microsoftonline.com/{azureAd["TenantId"]}/v2.0";

        // Audience must match the Application ID URI registered in Azure AD
        // (api://<client-id> or a custom URI).
        options.Audience = azureAd["Audience"];

        options.TokenValidationParameters = new TokenValidationParameters
        {
            ValidateIssuer = true,
            ValidateAudience = true,
            ValidateLifetime = true,
        };
    });

builder.Services.AddAuthorization();

// ── MCP Server ─────────────────────────────────────────────────────────────────
builder.Services
    .AddMcpServer()
    .WithHttpTransport()
    .WithTools<EchoTool>();

var app = builder.Build();

app.UseAuthentication();
app.UseAuthorization();

// Protect the MCP endpoint – every caller must present a valid Azure AD token.
app.MapMcp("/mcp").RequireAuthorization();

app.Run();

// ── Sample MCP Tool ────────────────────────────────────────────────────────────
[McpServerToolType]
file class EchoTool
{
    [McpServerTool, Description("Echoes the provided message back to the caller.")]
    public static string Echo(string message) => $"Echo: {message}";

    [McpServerTool, Description("Returns the current server UTC time.")]
    public static string GetServerTime() =>
        $"Server UTC time: {DateTime.UtcNow:yyyy-MM-dd HH:mm:ss}";
}
