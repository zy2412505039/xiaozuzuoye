/**
 * 前端 API 入口：把登录态注入独立 SDK（frontend/src/api/sdk.js）。
 * SDK 与 Vue 无关，可被外部脚本/客户端复用；这里只负责令牌与 401 跳转。
 */
import { createApi } from './sdk';
import { auth } from '../store/auth';

export const api = createApi({
  getToken: () => auth.state.token,
  onUnauthorized: () => {
    auth.logout();
    if (!location.hash.startsWith('#/login')) location.hash = '#/login';
  },
});

export { createApi };
