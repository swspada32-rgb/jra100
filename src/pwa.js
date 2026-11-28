import { registerSW } from "virtual:pwa-register";

export function registerPwaUpdates() {
  const notice = document.getElementById("pwa-update");
  const reload = document.getElementById("pwa-reload");
  const update = registerSW({
    immediate: true,
    onNeedRefresh() {
      notice.hidden = false;
    },
    onRegisteredSW(_url, registration) {
      if (!registration) return;
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible" && navigator.onLine) {
          registration.update().catch(() => {});
        }
      });
    },
    onRegisterError(error) {
      console.warn("オフライン機能の登録に失敗しました", error);
    },
  });
  reload.onclick = () => update(true);
}
