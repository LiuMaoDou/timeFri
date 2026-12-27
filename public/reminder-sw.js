// Mobile notification clicks should return to the existing timer when possible.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const tabs = await self.clients.matchAll({
      type: "window",
      includeUncontrolled: true,
    });
    const timer = tabs.find((tab) => new URL(tab.url).pathname === "/");
    return timer ? timer.focus() : self.clients.openWindow("/");
  })());
});
