#!/usr/bin/env python3
"""Show one desktop notification and open a URL when it is clicked.

Used instead of notify-send: Ubuntu's AppArmor profile for notify-send only allows Notify and
GetServerInformation, so its action buttons fail (GetCapabilities is denied), and GNOME delivers
ActionInvoked only to the connection that sent the notification. This helper keeps that connection.

Usage: notify_helper.py ICON TITLE BODY [URL]
"""
import sys

import gi

gi.require_version("Gio", "2.0")
from gi.repository import Gio, GLib  # noqa: E402

BUS_NAME = "org.freedesktop.Notifications"
PATH = "/org/freedesktop/Notifications"


def main():
    icon, title, body = sys.argv[1:4]
    url = sys.argv[4] if len(sys.argv) > 4 and sys.argv[4] else None
    actions = ["default", "打开看板", "open", "打开看板"] if url else []
    bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
    loop = GLib.MainLoop()
    sent = {"id": None}

    def on_signal(_conn, _sender, _path, _iface, signal, params):
        values = params.unpack()
        if values[0] != sent["id"]:
            return
        if signal == "ActionInvoked" and values[1] in ("open", "default"):
            Gio.AppInfo.launch_default_for_uri(url, None)
        loop.quit()

    if url:
        bus.signal_subscribe(BUS_NAME, BUS_NAME, None, PATH, None, Gio.DBusSignalFlags.NONE, on_signal)
    hints = {"desktop-entry": GLib.Variant("s", "fanout")}
    reply = bus.call_sync(
        BUS_NAME, PATH, BUS_NAME, "Notify",
        GLib.Variant("(susssasa{sv}i)", ("fanout", 0, icon, title, body, actions, hints, -1)),
        GLib.VariantType("(u)"), Gio.DBusCallFlags.NONE, -1, None,
    )
    sent["id"] = reply.unpack()[0]
    if url:
        GLib.timeout_add_seconds(12 * 3600, loop.quit)  # stop waiting eventually
        loop.run()


if __name__ == "__main__":
    main()
