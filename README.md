# Cloud Run Service

这个目录是给微信云托管部署的后端服务。

## 需要的环境变量

- `MYSQL_ADDRESS`
- `MYSQL_USERNAME`
- `MYSQL_PASSWORD`
- `MYSQL_DATABASE`
- `ADMIN_PASSWORD`

说明：
- 不要把数据库密码写进前端代码
- `ADMIN_PASSWORD` 是管理员登录密码
- 服务启动后会自动创建 `meal_app_meta` 表

## 接口

- `POST /api/meal-app`

请求体格式：

```json
{
  "action": "getState",
  "payload": {}
}
```

## 小程序端

前端已配置为：

- 云环境：`prod-3gnsphoqd2500c7f`
- 云托管服务：`express-4ujr`
- 路径：`/api/meal-app`
