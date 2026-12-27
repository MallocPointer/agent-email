#!/usr/bin/env python3
"""Agent mailbox helper.

Standard library only. Reads credentials from config.env in the same directory.

Examples:
  ./mail.py check
  ./mail.py list --limit 20
  ./mail.py read 42
  ./mail.py attachments 42
  ./mail.py download-attachment 42 0 ./downloads/file.pdf
  ./mail.py send --to someone@example.com --subject "Hello" --text "Hi"
  ./mail.py send --to someone@example.com --subject "Report" \
      --text "See attached." --attach ./report.pdf
  ./mail.py schedule list --state enabled
  ./mail.py schedule create --name "晨报" --to someone@example.com \
      --subject "Morning" --text "Report attached." \
      --at "2026-12-27T08:00" --attach ./report.pdf
  ./mail.py schedule create --name "每日提醒" --to someone@example.com \
      --subject "Reminder" --text "Daily" \
      --start-date 2026-12-27 --end-date 2027-01-31 --times "08:00,20:00"
"""

import argparse
import base64
import hashlib
import json
import mimetypes
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime
from email import policy
from email.parser import BytesParser

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(BASE_DIR, "config.env")

# Cloudflare Email Service per-message limits (checked 2026-12):
#   total message size 25 MiB including attachments, counted on the encoded
#   MIME message; all custom headers combined 16 KB.
MAX_MESSAGE_BYTES = 25 * 1024 * 1024
HEADER_BUDGET_BYTES = 16 * 1024
MIME_PART_OVERHEAD = 1024  # boundary + per-part headers, per attachment
BASE64_LINE_WIDTH = 76     # RFC 2045 line width, each line ends with CRLF


def base64_mime_size(decoded_len):
    """Bytes a decoded attachment occupies once base64-encoded in MIME."""
    b64_len = 4 * ((decoded_len + 2) // 3)
    lines = (b64_len + BASE64_LINE_WIDTH - 1) // BASE64_LINE_WIDTH
    return b64_len + 2 * lines


def max_decoded_for_budget(encoded_budget):
    """Largest decoded attachment total that fits an encoded-size budget."""
    if encoded_budget <= 0:
        return 0
    b64_budget = int(encoded_budget / (1 + 2.0 / BASE64_LINE_WIDTH))
    return b64_budget * 3 // 4


def load_config():
    config = {}
    with open(CONFIG_PATH, "r", encoding="utf-8") as handle:
        for raw in handle:
            line = raw.strip()
            if not line or line.startswith("#"):
                continue
            if "=" not in line:
                continue
            key, value = line.split("=", 1)
            value = value.strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
                value = value[1:-1]
            config[key.strip()] = value
    return config


class MailClient:
    def __init__(self, config):
        self.base = config["MAIL_API_BASE"].rstrip("/")
        self.address = config["MAIL_ADDRESS"]
        self.password = config["MAIL_PASSWORD"]
        self.site_password = config.get("MAIL_SITE_PASSWORD", "")
        self.jwt = config.get("MAIL_JWT", "")

    def request(self, method, path, body=None, auth=True):
        url = self.base + path
        data = None
        if body is not None:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers = {
            "User-Agent": "agent-email/1.0",
            "Accept": "application/json",
        }
        if data is not None:
            headers["Content-Type"] = "application/json"
        if self.site_password:
            headers["x-custom-auth"] = self.site_password
        if auth and self.jwt:
            headers["Authorization"] = "Bearer " + self.jwt
        req = urllib.request.Request(url, data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=60) as response:
                raw = response.read()
                return response.status, json.loads(raw.decode("utf-8") or "{}")
        except urllib.error.HTTPError as exc:
            raw = exc.read()
            try:
                payload = json.loads(raw.decode("utf-8") or "{}")
            except Exception:
                payload = {"raw": raw.decode("utf-8", errors="replace")[:1000]}
            return exc.code, payload

    def login(self):
        password_hash = hashlib.sha256(self.password.encode("utf-8")).hexdigest()
        status, data = self.request(
            "POST",
            "/api/address_login",
            {"email": self.address, "password": password_hash},
            auth=False,
        )
        if status != 200 or not isinstance(data, dict) or not data.get("jwt"):
            raise RuntimeError(f"login failed (HTTP {status}): {data}")
        self.jwt = data["jwt"]
        return data

    def api(self, method, path, body=None):
        status, data = self.request(method, path, body)
        if status == 401:
            self.login()
            status, data = self.request(method, path, body)
        return status, data


def fail(message, code=1):
    print(json.dumps({"ok": False, "error": message}, ensure_ascii=False, indent=2))
    return code


def print_json(data, code=0):
    print(json.dumps(data, ensure_ascii=False, indent=2))
    return code


def cmd_check(args, client):
    status, data = client.api("GET", "/api/settings")
    return print_json({"ok": status == 200, "http_status": status, "data": data}, 0 if status == 200 else 1)


def cmd_login(args, client):
    data = client.login()
    return print_json({"ok": True, "address": data.get("address"), "jwt": data.get("jwt")})


def cmd_list(args, client):
    status, data = client.api("GET", f"/api/parsed_mails?limit={args.limit}&offset=0")
    return print_json({"ok": status == 200, "http_status": status, "data": data}, 0 if status == 200 else 1)


def cmd_read(args, client):
    status, data = client.api("GET", f"/api/parsed_mail/{args.id}")
    return print_json({"ok": status == 200, "http_status": status, "data": data}, 0 if status == 200 else 1)


def cmd_raw(args, client):
    status, data = client.api("GET", f"/api/mail/{args.id}")
    if status != 200 or not isinstance(data, dict):
        return fail(f"raw fetch failed (HTTP {status})")
    raw = data.get("raw", "")
    if args.out:
        with open(args.out, "w", encoding="utf-8") as handle:
            handle.write(raw)
        return print_json({"ok": True, "saved": args.out, "bytes": len(raw)})
    print(raw)
    return 0


def cmd_attachments(args, client):
    status, data = client.api("GET", f"/api/parsed_mail/{args.id}")
    if status != 200 or not isinstance(data, dict):
        return fail(f"message fetch failed (HTTP {status})")
    return print_json({"ok": True, "attachments": data.get("attachments", [])})


def extract_attachments(raw_text):
    message = BytesParser(policy=policy.default).parsebytes(raw_text.encode("utf-8"))
    attachments = []
    for part in message.walk():
        filename = part.get_filename()
        if not filename:
            continue
        content = part.get_payload(decode=True) or b""
        attachments.append({
            "filename": filename,
            "type": part.get_content_type(),
            "content": content,
        })
    return attachments


def cmd_download_attachment(args, client):
    status, data = client.api("GET", f"/api/mail/{args.id}")
    if status != 200 or not isinstance(data, dict):
        return fail(f"raw fetch failed (HTTP {status})")
    attachments = extract_attachments(data.get("raw", ""))
    if not attachments:
        return fail("message has no attachments")
    if args.index < 0 or args.index >= len(attachments):
        return fail(f"attachment index out of range (0..{len(attachments) - 1})")
    attachment = attachments[args.index]
    with open(args.out, "wb") as handle:
        handle.write(attachment["content"])
    return print_json({
        "ok": True,
        "saved": args.out,
        "filename": attachment["filename"],
        "type": attachment["type"],
        "bytes": len(attachment["content"]),
    })


def cmd_send(args, client):
    if getattr(args, "attach", None):
        return send_with_attachments(args, client)
    status, data = client.api("POST", "/api/send_mail", {
        "from_name": args.from_name,
        "to_mail": args.to,
        "to_name": args.to_name,
        "subject": args.subject,
        "content": args.text,
        "is_html": args.html,
    })
    return print_json({"ok": status == 200, "http_status": status, "data": data}, 0 if status == 200 else 1)


def prepare_attachments(paths, text, override_type=None):
    body_bytes = len(text.encode("utf-8"))
    budget = MAX_MESSAGE_BYTES - HEADER_BUDGET_BYTES - body_bytes
    attachments = []
    encoded_total = 0
    decoded_total = 0
    for path in paths or []:
        with open(path, "rb") as handle:
            content = handle.read()
        encoded_total += base64_mime_size(len(content)) + MIME_PART_OVERHEAD
        decoded_total += len(content)
        if encoded_total > budget:
            max_decoded = max_decoded_for_budget(budget)
            raise ValueError(
                "attachments too large: encoded message would be ~"
                f"{encoded_total + body_bytes + HEADER_BUDGET_BYTES} bytes, "
                f"limit is {MAX_MESSAGE_BYTES} bytes "
                f"({MAX_MESSAGE_BYTES // (1024 * 1024)} MiB total, "
                f"{HEADER_BUDGET_BYTES // 1024} KiB headers, attachments base64-encoded); "
                f"raw attachments read so far: {decoded_total} bytes; "
                f"max about {max_decoded} bytes "
                f"({max_decoded / (1024 * 1024):.1f} MiB) for this body"
            )
        content_type = override_type or mimetypes.guess_type(path)[0] or "application/octet-stream"
        attachments.append({
            "filename": os.path.basename(path),
            "type": content_type,
            "content": base64.b64encode(content).decode("ascii"),
        })
    return attachments, decoded_total, encoded_total + body_bytes + HEADER_BUDGET_BYTES


def send_with_attachments(args, client):
    try:
        attachments, decoded_total, encoded_message_bytes = prepare_attachments(
            args.attach, args.text, getattr(args, "type", None)
        )
    except (OSError, ValueError) as exc:
        return fail(str(exc))
    status, data = client.api("POST", "/api/send_mail_with_attachments", {
        "from_name": args.from_name,
        "to_mail": args.to,
        "to_name": args.to_name,
        "subject": args.subject,
        "content": args.text,
        "is_html": args.html,
        "attachments": attachments,
    })
    return print_json({
        "ok": status == 200,
        "http_status": status,
        "attachment_bytes": decoded_total,
        "encoded_message_bytes": encoded_message_bytes,
        "data": data,
    }, 0 if status == 200 else 1)


def cmd_send_attachment(args, client):
    return send_with_attachments(args, client)


def cmd_sendbox(args, client):
    status, data = client.api("GET", f"/api/sendbox?limit={args.limit}&offset=0")
    return print_json({"ok": status == 200, "http_status": status, "data": data}, 0 if status == 200 else 1)


def cmd_search(args, client):
    status, data = client.api("GET", f"/api/parsed_mails?limit={args.limit}&offset=0")
    if status != 200 or not isinstance(data, dict):
        return fail(f"search failed (HTTP {status})")
    needle = args.query.lower()
    results = []
    for message in data.get("results", []):
        haystack = " ".join([
            str(message.get("sender") or ""),
            str(message.get("subject") or ""),
            str(message.get("text") or ""),
        ]).lower()
        if needle in haystack:
            results.append(message)
    return print_json({"ok": True, "count": len(results), "results": results})


def build_query(path, params):
    filtered = {key: value for key, value in params.items() if value not in (None, "")}
    if not filtered:
        return path
    return f"{path}?{urllib.parse.urlencode(filtered)}"


def normalize_local_minute(value):
    text = str(value).strip().replace(" ", "T")
    if len(text) == 16 and "T" in text:
        return text
    parsed = datetime.fromisoformat(text)
    return parsed.strftime("%Y-%m-%dT%H:%M")


def parse_csv(value):
    return [item.strip() for item in str(value or "").split(",") if item.strip()]


def cmd_schedule_list(args, client):
    path = build_query("/api/scheduler/schedules", {
        "q": args.q,
        "schedule_type": args.type,
        "state": args.state,
        "from": args.from_time,
        "to": args.to_time,
    })
    status, data = client.api("GET", path)
    return print_json({"ok": status == 200, "http_status": status, "data": data}, 0 if status == 200 else 1)


def cmd_schedule_create(args, client):
    attachments = []
    if args.attach:
        try:
            attachments, _, _ = prepare_attachments(args.attach, args.text, args.type)
        except (OSError, ValueError) as exc:
            return fail(str(exc))
    payload = {
        "name": args.name,
        "enabled": not args.disabled,
        "timezone": args.timezone,
        "group_ids": args.group_id or [],
        "recipients": args.to or [],
        "from_name": args.from_name,
        "subject": args.subject,
        "content": args.text,
        "is_html": args.html,
        "auto_delete_days": args.auto_delete_days,
        "attachments": attachments,
    }
    if args.at:
        try:
            payload["schedule_type"] = "once"
            payload["run_at_local"] = normalize_local_minute(args.at)
        except ValueError:
            return fail("--at 需要 YYYY-MM-DDTHH:mm 格式的时间")
    else:
        try:
            weekdays = [int(day) for day in parse_csv(args.weekdays)]
        except ValueError:
            return fail("--weekdays 需要 1-7 的数字，用逗号分隔")
        payload.update({
            "schedule_type": "recurring",
            "start_date": args.start_date,
            "end_date": args.end_date or None,
            "times": parse_csv(args.times),
            "weekdays": weekdays,
        })
    status, data = client.api("POST", "/api/scheduler/schedules", payload)
    return print_json({"ok": status == 200, "http_status": status, "data": data}, 0 if status == 200 else 1)


def cmd_schedule_toggle(args, client):
    status, data = client.api("POST", f"/api/scheduler/schedules/{args.id}/toggle")
    return print_json({"ok": status == 200, "http_status": status, "data": data}, 0 if status == 200 else 1)


def cmd_schedule_delete(args, client):
    status, data = client.api("DELETE", f"/api/scheduler/schedules/{args.id}")
    return print_json({"ok": status == 200, "http_status": status, "data": data}, 0 if status == 200 else 1)


def cmd_schedule_delete_completed(args, client):
    status, data = client.api("DELETE", "/api/scheduler/schedules/completed")
    return print_json({"ok": status == 200, "http_status": status, "data": data}, 0 if status == 200 else 1)


def cmd_schedule_status(args, client):
    status, data = client.api("GET", "/api/scheduler/status")
    return print_json({"ok": status == 200, "http_status": status, "data": data}, 0 if status == 200 else 1)


def cmd_schedule_cleanup(args, client):
    status, data = client.api("POST", "/api/scheduler/cleanup")
    return print_json({"ok": status == 200, "http_status": status, "data": data}, 0 if status == 200 else 1)


def cmd_schedule_groups(args, client):
    status, data = client.api("GET", "/api/scheduler/groups")
    return print_json({"ok": status == 200, "http_status": status, "data": data}, 0 if status == 200 else 1)


def cmd_schedule_group_create(args, client):
    recipients = []
    for item in args.to or []:
        recipients.extend(parse_csv(item))
    status, data = client.api("POST", "/api/scheduler/groups", {
        "name": args.name,
        "recipients": recipients,
    })
    return print_json({"ok": status == 200, "http_status": status, "data": data}, 0 if status == 200 else 1)


def cmd_schedule_group_delete(args, client):
    status, data = client.api("DELETE", f"/api/scheduler/groups/{args.id}")
    return print_json({"ok": status == 200, "http_status": status, "data": data}, 0 if status == 200 else 1)


def build_parser():
    parser = argparse.ArgumentParser(description="Agent mailbox helper")
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("check", help="login and fetch /api/settings")
    p.set_defaults(func=cmd_check)

    p = sub.add_parser("login", help="login and print the address JWT")
    p.set_defaults(func=cmd_login)

    p = sub.add_parser("list", help="list parsed messages")
    p.add_argument("--limit", type=int, default=20)
    p.set_defaults(func=cmd_list)

    p = sub.add_parser("read", help="read one parsed message")
    p.add_argument("id")
    p.set_defaults(func=cmd_read)

    p = sub.add_parser("raw", help="download the raw RFC822 message")
    p.add_argument("id")
    p.add_argument("--out")
    p.set_defaults(func=cmd_raw)

    p = sub.add_parser("attachments", help="list attachment metadata")
    p.add_argument("id")
    p.set_defaults(func=cmd_attachments)

    p = sub.add_parser("download-attachment", help="save one attachment from the raw message")
    p.add_argument("id")
    p.add_argument("index", type=int)
    p.add_argument("out")
    p.set_defaults(func=cmd_download_attachment)

    p = sub.add_parser("send", help="send a text or HTML email, with optional attachments")
    p.add_argument("--to", required=True)
    p.add_argument("--subject", required=True)
    p.add_argument("--text", required=True)
    p.add_argument("--from-name", default="Agent")
    p.add_argument("--to-name", default="")
    p.add_argument("--html", action="store_true")
    p.add_argument("--attach", action="append", help="attach files; switches to attachment API")
    p.add_argument("--type", help="override MIME type for all attachments")
    p.set_defaults(func=cmd_send)

    p = sub.add_parser("send-attachment", help="send email with one or more attachments")
    p.add_argument("--to", required=True)
    p.add_argument("--subject", required=True)
    p.add_argument("--text", required=True)
    p.add_argument("--attach", action="append", required=True)
    p.add_argument("--from-name", default="Agent")
    p.add_argument("--to-name", default="")
    p.add_argument("--type")
    p.add_argument("--html", action="store_true")
    p.set_defaults(func=cmd_send_attachment)

    p = sub.add_parser("sendbox", help="list sent mail")
    p.add_argument("--limit", type=int, default=20)
    p.set_defaults(func=cmd_sendbox)

    p = sub.add_parser("search", help="search sender/subject/text in the latest messages")
    p.add_argument("query")
    p.add_argument("--limit", type=int, default=50)
    p.set_defaults(func=cmd_search)

    p = sub.add_parser("schedule", help="manage scheduled email rules and recipient groups")
    schedule_sub = p.add_subparsers(dest="schedule_command", required=True)

    s = schedule_sub.add_parser("list", help="list scheduled rules with optional filters")
    s.add_argument("--q", help="keyword: name/subject/content/recipient/group/attachment/ID")
    s.add_argument("--type", choices=["once", "recurring"], help="schedule type")
    s.add_argument("--state", choices=["enabled", "completed", "failed", "disabled"], help="rule state")
    s.add_argument("--from", dest="from_time", help="coverage range start (ISO time/date)")
    s.add_argument("--to", dest="to_time", help="coverage range end (ISO time/date)")
    s.set_defaults(func=cmd_schedule_list)

    s = schedule_sub.add_parser("create", help="create a one-off or recurring scheduled email")
    s.add_argument("--name", required=True)
    s.add_argument("--to", action="append", default=[], help="recipient email, repeatable")
    s.add_argument("--group-id", action="append", type=int, default=[], help="recipient group id, repeatable")
    s.add_argument("--subject", required=True)
    s.add_argument("--text", required=True)
    s.add_argument("--from-name", default="Agent")
    s.add_argument("--html", action="store_true")
    s.add_argument("--timezone", default="Asia/Shanghai")
    mode = s.add_mutually_exclusive_group(required=True)
    mode.add_argument("--at", help="one-off local datetime: YYYY-MM-DDTHH:mm (in --timezone)")
    mode.add_argument("--start-date", help="recurring start date: YYYY-MM-DD")
    s.add_argument("--end-date", help="recurring optional end date: YYYY-MM-DD")
    s.add_argument("--times", default="08:00", help="recurring times, comma separated HH:MM")
    s.add_argument("--weekdays", default="1,2,3,4,5,6,7", help="1=Mon..7=Sun, comma separated")
    s.add_argument("--auto-delete-days", type=int, choices=[0, 30], default=0)
    s.add_argument("--disabled", action="store_true")
    s.add_argument("--attach", action="append", help="attach files, repeatable")
    s.add_argument("--type", help="override MIME type for all attachments")
    s.set_defaults(func=cmd_schedule_create)

    s = schedule_sub.add_parser("toggle", help="enable or disable a scheduled rule")
    s.add_argument("id", type=int)
    s.set_defaults(func=cmd_schedule_toggle)

    s = schedule_sub.add_parser("delete", help="delete one scheduled rule")
    s.add_argument("id", type=int)
    s.set_defaults(func=cmd_schedule_delete)

    s = schedule_sub.add_parser("delete-completed", help="delete all completed/failed rules")
    s.set_defaults(func=cmd_schedule_delete_completed)

    s = schedule_sub.add_parser("status", help="show the live Durable Object alarm and pending count")
    s.set_defaults(func=cmd_schedule_status)

    s = schedule_sub.add_parser("cleanup", help="run 30-day retention cleanup now")
    s.set_defaults(func=cmd_schedule_cleanup)

    s = schedule_sub.add_parser("groups", help="list recipient groups")
    s.set_defaults(func=cmd_schedule_groups)

    s = schedule_sub.add_parser("group-create", help="create a recipient group")
    s.add_argument("--name", required=True)
    s.add_argument("--to", action="append", required=True, help="recipient email, repeatable")
    s.set_defaults(func=cmd_schedule_group_create)

    s = schedule_sub.add_parser("group-delete", help="delete a recipient group")
    s.add_argument("id", type=int)
    s.set_defaults(func=cmd_schedule_group_delete)

    return parser


def main():
    args = build_parser().parse_args()
    config = load_config()
    client = MailClient(config)
    try:
        return args.func(args, client)
    except Exception as exc:
        return fail(str(exc))


if __name__ == "__main__":
    sys.exit(main())
