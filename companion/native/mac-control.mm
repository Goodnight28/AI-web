#include <node_api.h>
#import <Cocoa/Cocoa.h>
#import <ApplicationServices/ApplicationServices.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <ImageIO/ImageIO.h>
#include <memory>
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
    // Node's libuv loop does not service AppKit's main run loop. NSWorkspace
    // caches the frontmost app until its activation notifications are delivered.
    // Drain ready sources without waiting so frame/input guards see the current
    // app, including a switch away from the app captured in the last frame.
    CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0, false);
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
static napi_value requestInput(napi_env env, napi_callback_info info) {
  NSDictionary* options = @{(__bridge NSString*)kAXTrustedCheckOptionPrompt: @YES};
  return boolean(env, AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)options));
}
static napi_value displays(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    uint32_t count=0; CGGetActiveDisplayList(0,nullptr,&count); std::vector<CGDirectDisplayID> ids(count); CGGetActiveDisplayList(count,ids.data(),&count);
    napi_value out; napi_create_array_with_length(env,count,&out);
    for(uint32_t i=0;i<count;i++) {
      auto id=ids[i]; CGRect r=CGDisplayBounds(id); napi_value item,bounds; napi_create_object(env,&item);napi_create_object(env,&bounds);
      property(env,item,"id",number(env,id)); property(env,item,"name",string(env,[NSString stringWithFormat:@"Экран %u",id]));
      property(env,item,"primary",boolean(env,id==CGMainDisplayID())); property(env,item,"scaleFactor",number(env,r.size.width>0?CGDisplayPixelsWide(id)/r.size.width:1));
      property(env,bounds,"x",number(env,r.origin.x));property(env,bounds,"y",number(env,r.origin.y));property(env,bounds,"width",number(env,r.size.width));property(env,bounds,"height",number(env,r.size.height));property(env,item,"bounds",bounds);napi_set_element(env,out,i,item);
    }return out;
  }
}
struct CaptureResult { CGImageRef image=nullptr; std::string error; ~CaptureResult(){if(image)CGImageRelease(image);} };
struct Capture { napi_async_work work; napi_deferred deferred; CGDirectDisplayID display; int width,height=0;std::string data,error; };
static void captureWork(napi_env env,void* context) {
 @autoreleasepool {
  auto task=(Capture*)context;
  if(!CGPreflightScreenCaptureAccess()){task->error="Разрешите запись экрана для AI-web в настройках macOS";return;}
  auto result=std::make_shared<CaptureResult>();
  if(@available(macOS 14.0,*)) {
    dispatch_semaphore_t done=dispatch_semaphore_create(0);auto id=task->display;auto width=task->width;
    [SCShareableContent getShareableContentExcludingDesktopWindows:NO onScreenWindowsOnly:YES completionHandler:^(SCShareableContent* content,NSError* problem){
      SCDisplay* display=nil;for(SCDisplay* d in content.displays)if(d.displayID==id){display=d;break;}
      if(problem||!display){result->error=(problem.localizedDescription?:@"Экран не найден").UTF8String;dispatch_semaphore_signal(done);return;}
      SCContentFilter* filter=[[SCContentFilter alloc]initWithDisplay:display excludingWindows:@[]];SCStreamConfiguration* config=[SCStreamConfiguration new];config.width=width;config.height=(size_t)ceil((double)width*display.height/display.width);config.showsCursor=YES;
      [SCScreenshotManager captureImageWithFilter:filter configuration:config completionHandler:^(CGImageRef value,NSError* failure){if(value)result->image=CGImageRetain(value);if(failure)result->error=failure.localizedDescription.UTF8String;dispatch_semaphore_signal(done);}];
    }];
    // The event loop remains available for local Stop/cancel while this worker waits.
    if(dispatch_semaphore_wait(done,dispatch_time(DISPATCH_TIME_NOW,20*NSEC_PER_SEC))!=0){task->error="macOS не ответила на запрос снимка экрана";return;}
  } else {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    result->image=CGDisplayCreateImage(task->display);
#pragma clang diagnostic pop
  }
  if(!result->image){task->error=result->error.empty()?"macOS не вернула снимок экрана":result->error;return;}
  NSBitmapImageRep* rep=[[NSBitmapImageRep alloc]initWithCGImage:result->image];
  if(rep.pixelsWide>task->width){NSInteger w=task->width,h=(NSInteger)ceil((double)w*rep.pixelsHigh/rep.pixelsWide);NSBitmapImageRep* resized=[[NSBitmapImageRep alloc]initWithBitmapDataPlanes:nullptr pixelsWide:w pixelsHigh:h bitsPerSample:8 samplesPerPixel:4 hasAlpha:YES isPlanar:NO colorSpaceName:NSDeviceRGBColorSpace bytesPerRow:0 bitsPerPixel:0];NSGraphicsContext* graphics=[NSGraphicsContext graphicsContextWithBitmapImageRep:resized];[NSGraphicsContext saveGraphicsState];[NSGraphicsContext setCurrentContext:graphics];[[[NSImage alloc]initWithCGImage:rep.CGImage size:NSMakeSize(w,h)]drawInRect:NSMakeRect(0,0,w,h)];[NSGraphicsContext restoreGraphicsState];rep=resized;}
  NSData* jpeg=[rep representationUsingType:NSBitmapImageFileTypeJPEG properties:@{NSImageCompressionFactor:@0.8}];if(!jpeg){task->error="Не удалось сохранить снимок";return;}
  task->height=(int)rep.pixelsHigh;task->width=(int)rep.pixelsWide;task->data=[jpeg base64EncodedStringWithOptions:0].UTF8String;
 }
}
static void captureComplete(napi_env env,napi_status status,void* context) {
 auto task=(Capture*)context;
 if(status!=napi_ok||!task->error.empty()){napi_value message,error;napi_create_string_utf8(env,task->error.empty()?"Capture canceled":task->error.c_str(),NAPI_AUTO_LENGTH,&message);napi_create_error(env,nullptr,message,&error);napi_reject_deferred(env,task->deferred,error);}
 else{napi_value out,data;napi_create_object(env,&out);property(env,out,"width",number(env,task->width));property(env,out,"height",number(env,task->height));property(env,out,"mimeType",string(env,@"image/jpeg"));napi_create_string_utf8(env,task->data.c_str(),task->data.size(),&data);property(env,out,"data",data);napi_resolve_deferred(env,task->deferred,out);}
 napi_delete_async_work(env,task->work);delete task;
}
static napi_value capture(napi_env env,napi_callback_info info) {
 napi_value args[2];size_t argc=2;double id,width;napi_get_cb_info(env,info,&argc,args,nullptr,nullptr);
 if(argc!=2||!numeric(env,args[0],&id)||!numeric(env,args[1],&width)||id<1||floor(id)!=id||width<1||width>4096||floor(width)!=width)return fail(env,"Invalid capture arguments");
 auto task=new Capture{};task->display=(CGDirectDisplayID)id;task->width=(int)width;napi_value promise,name;napi_create_promise(env,&task->deferred,&promise);napi_create_string_utf8(env,"AI-web ScreenCapture",NAPI_AUTO_LENGTH,&name);
 if(napi_create_async_work(env,nullptr,name,captureWork,captureComplete,task,&task->work)!=napi_ok){delete task;return fail(env,"Could not queue capture");}
 napi_queue_async_work(env,task->work);return promise;
}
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
  if (!trusted()) return fail(env, "Разрешите AI-web в macOS: Конфиденциальность и безопасность → Универсальный доступ");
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
  if (!trusted()) return fail(env, "Для прокрутки нужен Универсальный доступ для AI-web");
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
  if (!trusted()) return fail(env, "Для клавиатуры нужен Универсальный доступ для AI-web");
  CGEventRef event = CGEventCreateKeyboardEvent(nullptr, (CGKeyCode)(int)code, down);
  if (!event) return fail(env, "Could not create keyboard event");
  CGEventSetFlags(event, (CGEventFlags)(uint64_t)flags); CGEventPost(kCGHIDEventTap, event); CFRelease(event);
  return boolean(env, true);
}
static napi_value text(napi_env env, napi_callback_info info) {
  napi_value arg; size_t argc = 1, length = 0; napi_get_cb_info(env, info, &argc, &arg, nullptr, nullptr);
  if (argc != 1 || napi_get_value_string_utf16(env, arg, nullptr, 0, &length) != napi_ok || length == 0 || length > 20) return fail(env, "Text chunk must contain 1–20 UTF-16 units");
  std::vector<char16_t> buffer(length + 1); napi_get_value_string_utf16(env, arg, buffer.data(), buffer.size(), &length);
  if (!trusted()) return fail(env, "Для ввода текста нужен Универсальный доступ для AI-web");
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
    {"requestInput",nullptr,requestInput,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"displays",nullptr,displays,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"capture",nullptr,capture,nullptr,nullptr,nullptr,napi_default,nullptr},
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
