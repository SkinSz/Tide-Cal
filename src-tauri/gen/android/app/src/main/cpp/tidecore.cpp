// JNI glue of CoreService (TD-149 WP 3): pipe() and node::Start. libnode.so is dlopen'ed at run time with
// RTLD_GLOBAL so that the addon libbetter_sqlite3.so (NEEDED libnode.so) resolves v8:: / node:: symbols.
// node::Start is declared by hand (int Start(int, char**), Node 24), so no Node headers are needed to build.
#include <jni.h>
#include <dlfcn.h>
#include <unistd.h>
#include <fcntl.h>
#include <android/log.h>
#include <cstring>
#include <string>
#include <vector>
#include <atomic>

#define TAG "TideCore"
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

static std::atomic<bool> g_started{false};

extern "C" JNIEXPORT jintArray JNICALL
Java_com_tide_app_NativeCore_pipe(JNIEnv* env, jclass) {
    int fds[2];
    if (pipe2(fds, O_CLOEXEC) != 0) return nullptr;
    jintArray r = env->NewIntArray(2);
    if (!r) { close(fds[0]); close(fds[1]); return nullptr; }
    env->SetIntArrayRegion(r, 0, 2, fds);
    return r;
}

// Blocks until node::Start returns. Refuses a second call: Node can start once per process.
extern "C" JNIEXPORT jint JNICALL
Java_com_tide_app_NativeCore_startNode(JNIEnv* env, jclass, jstring libnodePath, jobjectArray args) {
    if (g_started.exchange(true)) { LOGE("node::Start already called in this process"); return -100; }
    const char* p = env->GetStringUTFChars(libnodePath, nullptr);
    if (!p) { LOGE("libnode path not readable"); return -103; }
    void* h = dlopen(p, RTLD_NOW | RTLD_GLOBAL);
    if (!h) { LOGE("dlopen %s failed: %s", p, dlerror()); env->ReleaseStringUTFChars(libnodePath, p); return -101; }
    env->ReleaseStringUTFChars(libnodePath, p);
    using StartFn = int (*)(int, char**);
    auto start = reinterpret_cast<StartFn>(dlsym(h, "_ZN4node5StartEiPPc"));
    if (!start) { LOGE("dlsym node::Start failed: %s", dlerror()); return -102; }
    // argv must be one contiguous block (libuv uv_setup_args moves it).
    jsize n = env->GetArrayLength(args);
    std::vector<std::string> strs;
    for (jsize i = 0; i < n; i++) {
        auto s = (jstring)env->GetObjectArrayElement(args, i);
        const char* c = s ? env->GetStringUTFChars(s, nullptr) : nullptr;
        if (!c) { LOGE("argument %d not readable", (int)i); return -104; }
        strs.emplace_back(c);
        env->ReleaseStringUTFChars(s, c);
    }
    size_t total = 0;
    for (auto& s : strs) total += s.size() + 1;
    char* block = new char[total];
    char** argv = new char*[n + 1];
    char* w = block;
    for (jsize i = 0; i < n; i++) { argv[i] = w; memcpy(w, strs[i].c_str(), strs[i].size() + 1); w += strs[i].size() + 1; }
    argv[n] = nullptr;
    return start((int)n, argv);
}
