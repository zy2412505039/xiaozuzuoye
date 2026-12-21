import { reactive, computed } from 'vue';

const state = reactive({
  token: localStorage.getItem('ftz_token') || '',
  user: JSON.parse(localStorage.getItem('ftz_user') || 'null'),
});

export const auth = {
  state,
  isLogin: computed(() => !!state.token),
  role: computed(() => state.user?.role || ''),
  set(token, user) {
    state.token = token;
    state.user = user;
    localStorage.setItem('ftz_token', token);
    localStorage.setItem('ftz_user', JSON.stringify(user));
  },
  logout() {
    state.token = '';
    state.user = null;
    localStorage.removeItem('ftz_token');
    localStorage.removeItem('ftz_user');
  },
};
