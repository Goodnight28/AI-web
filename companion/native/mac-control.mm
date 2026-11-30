#include <node_api.h>
#import <Cocoa/Cocoa.h>
#import <ApplicationServices/ApplicationServices.h>
#include <cmath>
#include <vector>
#include <string>

static napi_value fail(napi_env env, const char* message) { napi_throw_error(env, nullptr, message); return nullptr; }
static napi_value boolean(napi_env env, bool value) { napi_value out; napi_get_boolean(env, value, &out); return out; }
static void property(napi_env env, napi_value object, const char* name, napi_value value) { napi_set_named_property(env, object, name, value); }
static napi_value number(napi_env env, double value) { napi_value out; napi_create_double(env, value, &out); return out; }
static napi_value string(napi_env env, NSString* value) { napi_value out; napi_create_string_utf8(env, value ? value.UTF8String : "", NAPI_AUTO_LENGTH, &out); return out; }
static bool numeric(napi_env env, napi_value value, double* out) { return napi_get_value_double(env, value, out) == napi_ok && std::isfinite(*out); }
static bool trusted() { return AXIsProcessTrusted() && CGPreflightPostEventAccess(); }
static napi_value status(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    napi_value out; napi_create_object(env, &out);
    property(env, out, "accessibility", boolean(env, AXIsProcessTrusted()));
    property(env, out, "postEvents", boolean(env, CGPreflightPostEventAccess()));
    property(env, out, "screen", boolean(env, CGPreflightScreenCaptureAccess()));
    NSRunningApplication* app = NSWorkspace.sharedWorkspace.frontmostApplication;
    property(env, out, "foregroundPid", number(env, app ? app.processIdentifier : 0));
    property(env, out, "foregroundName", string(env, app.localizedName));
    return out;
  }
}
static napi_value requestScreen(napi_env env, napi_callback_info info) { return boolean(env, CGRequestScreenCaptureAccess()); }
static napi_value mouse(napi_env env, napi_callback_info info) {
  napi_value args[6]; size_t argc = 6; napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc != 6) return fail(env, "Invalid mouse arguments");
  char kind[16]; size_t length = 0; double x, y, button, count, flags;
  if (napi_get_value_string_utf8(env, args[0], kind, sizeof(kind), &length) != napi_ok || length >= sizeof(kind) || !numeric(env, args[1], &x) || !numeric(env, args[2], &y) || !numeric(env, args[3], &button) || !numeric(env, args[4], &count) || !numeric(env, args[5], &flags) || fabs(x) > 100000 || fabs(y) > 100000 || button < 0 || button > 2 || floor(button) != button || count < 1 || count > 3 || floor(count) != count || flags < 0 || flags > 0xffffffff) return fail(env, "Invalid mouse arguments");
  CGEventType type;
  std::string action(kind);
  if (action == "move") type = kCGEventMouseMoved;
  else if (action == "down") type = button == 0 ? kCGEventLeftMouseDown : button == 1 ? kCGEventRightMouseDown : kCGEventOtherMouseDown;
  else if (action == "up") type = button == 0 ? kCGEventLeftMouseUp : button == 1 ? kCGEventRightMouseUp : kCGEventOtherMouseUp;
  else if (action == "drag") type = button == 0 ? kCGEventLeftMouseDragged : button == 1 ? kCGEventRightMouseDragged : kCGEventOtherMouseDragged;
  else return fail(env, "Unknown mouse event");
  if (!trusted()) return fail(env, "Разрешите AI-web Connect в macOS: Конфиденциальность и безопасность → Универсальный доступ");
  CGEventRef event = CGEventCreateMouseEvent(nullptr, type, CGPointMake(x, y), (CGMouseButton)(int)button);
  if (!event) return fail(env, "Could not create mouse event");
  CGEventSetFlags(event, (CGEventFlags)(uint64_t)flags);
  CGEventSetIntegerValueField(event, kCGMouseEventClickState, (int64_t)count);
  CGEventPost(kCGHIDEventTap, event); CFRelease(event);
  return boolean(env, true);
}
static napi_value scroll(napi_env env, napi_callback_info info) {
  napi_value args[4]; size_t argc = 4; napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  double dx, dy, x, y;
  if (argc != 4 || !numeric(env, args[0], &dx) || !numeric(env, args[1], &dy) || !numeric(env, args[2], &x) || !numeric(env, args[3], &y) || fabs(dx) > 2000 || fabs(dy) > 2000 || fabs(x) > 100000 || fabs(y) > 100000) return fail(env, "Invalid scroll arguments");
  if (!trusted()) return fail(env, "Для прокрутки нужен Универсальный доступ для AI-web Connect");
  CGEventRef event = CGEventCreateScrollWheelEvent(nullptr, kCGScrollEventUnitPixel, 2, (int32_t)-dy, (int32_t)-dx);
  if (!event) return fail(env, "Could not create scroll event");
  CGEventSetLocation(event, CGPointMake(x, y));
  CGEventSetFlags(event, 0);
  CGEventPost(kCGHIDEventTap, event); CFRelease(event); return boolean(env, true);
}
static napi_value key(napi_env env, napi_callback_info info) {
  napi_value args[3]; size_t argc = 3; napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  double code, flags; bool down;
  if (argc != 3 || !numeric(env, args[0], &code) || code < 0 || code > 127 || floor(code) != code || napi_get_value_bool(env, args[1], &down) != napi_ok || !numeric(env, args[2], &flags) || flags < 0 || flags > 0xffffffff) return fail(env, "Invalid keyboard arguments");
  if (!trusted()) return fail(env, "Для клавиатуры нужен Универсальный доступ для AI-web Connect");
  CGEventRef event = CGEventCreateKeyboardEvent(nullptr, (CGKeyCode)(int)code, down);
  if (!event) return fail(env, "Could not create keyboard event");
  CGEventSetFlags(event, (CGEventFlags)(uint64_t)flags); CGEventPost(kCGHIDEventTap, event); CFRelease(event);
  return boolean(env, true);
}
static napi_value text(napi_env env, napi_callback_info info) {
  napi_value arg; size_t argc = 1, length = 0; napi_get_cb_info(env, info, &argc, &arg, nullptr, nullptr);
  if (argc != 1 || napi_get_value_string_utf16(env, arg, nullptr, 0, &length) != napi_ok || length == 0 || length > 20) return fail(env, "Text chunk must contain 1–20 UTF-16 units");
  std::vector<char16_t> buffer(length + 1); napi_get_value_string_utf16(env, arg, buffer.data(), buffer.size(), &length);
  if (!trusted()) return fail(env, "Для ввода текста нужен Универсальный доступ для AI-web Connect");
  for (bool down : { true, false }) {
    CGEventRef event = CGEventCreateKeyboardEvent(nullptr, 0, down);
    if (!event) return fail(env, "Could not create text event");
    CGEventKeyboardSetUnicodeString(event, length, reinterpret_cast<const UniChar*>(buffer.data()));
    CGEventSetFlags(event, 0); CGEventPost(kCGHIDEventTap, event); CFRelease(event);
  }
  return boolean(env, true);
}
static napi_value initialize(napi_env env, napi_value exports) {
  const napi_property_descriptor methods[] = {
    {"status", nullptr, status, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"requestScreen", nullptr, requestScreen, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"mouse", nullptr, mouse, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"scroll", nullptr, scroll, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"key", nullptr, key, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"text", nullptr, text, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods); return exports;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, initialize)
