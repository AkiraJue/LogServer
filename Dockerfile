# ============ 构建阶段 ============
FROM mcr.microsoft.com/dotnet/sdk:8.0 AS build
WORKDIR /src

# 复制 csproj 并还原依赖（利用 Docker 层缓存）
COPY src/LogServer.Api/LogServer.Api.csproj src/LogServer.Api/
RUN dotnet restore "src/LogServer.Api/LogServer.Api.csproj"

# 复制所有源码并发布
COPY . .
RUN dotnet publish "src/LogServer.Api/LogServer.Api.csproj" \
    -c Release \
    -o /app/publish \
    --no-restore

# ============ 运行阶段 ============
FROM mcr.microsoft.com/dotnet/aspnet:8.0 AS runtime
WORKDIR /app

# 创建数据目录（用于 SQLite 数据库文件）
RUN mkdir -p /app/data

# 设置环境变量
ENV ASPNETCORE_ENVIRONMENT=Production
ENV LogServer__DatabasePath=/app/data/logs.db
ENV ASPNETCORE_URLS=http://0.0.0.0:5199

# 从构建阶段复制发布文件
COPY --from=build /app/publish .

# 暴露端口
EXPOSE 5199

# 启动应用
ENTRYPOINT ["dotnet", "LogServer.Api.dll"]
