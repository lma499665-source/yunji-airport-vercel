# 云际机场 · Vercel 出口节点

把 Vercel 函数当作机场的一条**出口线路**，认证和流量计费全部留在 Cloudflare Worker。

## 为什么这样改

原项目（`vvxw/deploy-vercel`）是「用户直连 Vercel」的设计：

- 全站共用一个 UUID，没有账号概念
- 转发是纯管道 `duplex.pipe(socket).pipe(duplex)`，不统计任何字节
- 因此无法接入机场计费

改完之后它变成了**出口**角色：

```
客户端 --VLESS/WS--> Worker（认证 + 计费）--WS--> Vercel（转发）--> 目标站
```

用户永远不会直接连到 Vercel，也不需要知道它的地址。Worker 在转发前已经完成：

1. 校验用户的 VLESS UUID 和订阅 token
2. 检查套餐是否有效、是否被封禁
3. 打开 Durable Object 控制会话（并发 IP 限制、强制下线）
4. 逐块统计上下行字节并按倍率扣额度

**Vercel 只做一件事：把 Worker 给它的字节转发到目标站。**

## 部署步骤

### 1. 建私密仓库

把这个目录推到你自己的**私密** GitHub 仓库。

### 2. 在 Vercel 导入

打开 Vercel 控制台 → **New Project** → Import 该仓库 → 直接 Deploy。

不需要改任何构建配置，`vercel.json` 已经写好。

### 3. 设置环境变量（最重要）

在 Vercel 项目 → Settings → Environment Variables 添加：

| 变量 | 说明 | 示例 |
|---|---|---|
| `VERCEL_TOKEN` | **必填**。和 Worker 共享的密钥，至少 16 位 | `yj_8f3k2m9xQvLpR7sT` |
| `TUNNEL_PATH` | 隧道路径，可选，默认 `/_tunnel` | `/_tunnel` |
| `SHOW_LOG` | 设为任意值开启日志 | `1` |

> **不设 `VERCEL_TOKEN` 的话函数会拒绝所有连接。** 这是故意的：否则它就是一个公开的开放代理，Vercel 会封号。

### 4. 拿到域名

部署后你会得到一个 `xxx.vercel.app` 域名。构造隧道地址：

```
wss://xxx.vercel.app/_tunnel
```

### 5. 在 Worker 后台添加

后台 → 链式代理 → 添加链式入口 → 上游方式选 **Vercel 出口**，填：

- **Vercel 隧道地址**：`wss://xxx.vercel.app/_tunnel`
- **共享密钥**：上面设置的 `VERCEL_TOKEN`

保存后，这个入口就会出现在所有有效用户的订阅里，**流量照常计入他们的额度**。

## 可选：套 Cloudflare 反代

Vercel 的 `*.vercel.app` 在国内经常被墙。可以用你自己域名下的 Worker 反代：

```js
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    url.hostname = 'xxx.vercel.app';   // 你的 Vercel 域名
    return fetch(new URL(url), request);
  },
};
```

然后把隧道地址写成你反代后的域名。

## 区域选择

`vercel.json` 里 `regions` 决定出口位置。常用：

| 代码 | 位置 | 代码 | 位置 |
|---|---|---|---|
| `hnd1` | 日本东京 | `sfo1` | 美国旧金山 |
| `kix1` | 日本大阪 | `iad1` | 美国华盛顿 |
| `icn1` | 韩国首尔 | `pdx1` | 美国波特兰 |
| `hkg1` | 中国香港 | `fra1` | 德国法兰克福 |
| `sin1` | 新加坡 | `lhr1` | 英国伦敦 |

改完重新部署即可。

## 必须知道的限制

| 限制 | 说明 |
|---|---|
| **Vercel ToS** | 用 Vercel 做代理违反其服务条款，免费层尤其容易被封。**不要放关键流量，当作备用线路。** |
| **函数超时** | `maxDuration: 300` 秒，长连接会被切断。Worker 侧会自动重连，但会出现短暂中断。 |
| **无状态** | 函数随时可能被杀，**所有状态都在 Worker 侧**，所以计费不受影响。 |
| **上下行都走函数** | Vercel 侧的带宽也有额度限制，大流量会触发限速。 |
| **延迟** | 多一跳 WebSocket，比直连 SK5 略高。 |

## 安全设计

- 目标地址过滤：拒绝 `localhost`、内网段、`.local`、`.internal`
- 常量时间比较 token，避免时序泄漏
- 路径不对或 token 不对一律关闭连接
- 非隧道路径返回普通 404 页面，看起来就是个静态站

## 文件说明

```
index.js      隧道服务（约 180 行）
package.json  只需 ws 依赖
vercel.json   部署配置
```
