// N-API binding for vendored whisper.cpp.
//
// Memory-safety design (see docs/DEV.md for full rationale):
//   - TranscribeWorker holds a Napi::ObjectReference (Persistent) to its
//     parent WhisperModel JS object. This pins the model alive across the
//     async boundary, so JS GC cannot collect it while a worker is queued.
//   - WhisperModel owns a mutex. TranscribeWorker::Execute locks it,
//     so concurrent transcribe() calls on the same model serialize cleanly
//     instead of racing on whisper_full's internal state.
//   - A stopped transcription ends on the worker thread, in its own time.
//     The stop function only sets a flag. Both the function and the worker
//     hold the flag through a std::shared_ptr, so whichever goes last frees
//     it, and calling stop after the transcription has ended is harmless.
//   - WhisperModel owns an atomic in-flight counter. Free() refuses (throws
//     a JS error) when in-flight is non-zero. The destructor is a safety
//     net only; given the Persistent ref it should never run while busy.
//   - Errors raised inside Execute() use SetError() (NOT C++ throw, which
//     is undefined off the JS thread). OnError translates to JS rejection.
//   - PCM data is COPIED from the JS-managed Float32Array into a heap
//     std::vector<float> before queuing, so the JS buffer can be GC'd.
//   - Float32Array.ElementLength() is the float count, NOT byte count.
//     Using ByteLength() here would over-read by 4x.

#include <napi.h>
#include <whisper.h>
#include <atomic>
#include <chrono>
#include <cmath>
#include <limits>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

class WhisperModel; // forward

// whisper.cpp runs at most 8 decoders (WHISPER_MAX_DECODERS in whisper.cpp,
// which the public header does not export), so a beam can be at most 8 wide.
static const int WHISPER_MAX_BEAM_SIZE = 8;

// How voice detection tells speech from silence. whisper.cpp's own values
// (0.5, 250 and 30) lose words next to a pause: a soft first word is cut off,
// and a short word on its own is dropped.
static const float VAD_THRESHOLD = 0.35f;
static const int VAD_MIN_SPEECH_MS = 100;
static const int VAD_SPEECH_PAD_MS = 300;

// How often a transcription that is waiting for its turn on the model checks
// whether it has been stopped.
static const std::chrono::milliseconds STOP_CHECK_INTERVAL(20);

static const char* STOPPED_MESSAGE = "transcription stopped";

using StopFlag = std::shared_ptr<std::atomic<bool>>;

class TranscribeWorker : public Napi::AsyncWorker {
 public:
  TranscribeWorker(Napi::Env env,
                   Napi::Promise::Deferred deferred,
                   Napi::ObjectReference modelRef,
                   WhisperModel* model,
                   std::vector<float> pcm,
                   std::string language,
                   bool translate,
                   std::string vadModelPath,
                   int beamSize,
                   std::string initialPrompt,
                   StopFlag stopFlag);

  ~TranscribeWorker() override;

  void Execute() override;
  void OnOK() override;
  void OnError(const Napi::Error& err) override;

 private:
  Napi::Promise::Deferred deferred_;
  Napi::ObjectReference modelRef_; // pins the WhisperModel JS object alive
  WhisperModel* model_;
  std::vector<float> pcm_;
  std::string language_;
  bool translate_;
  // Empty means VAD is off. The worker owns the string, so the c_str()
  // handed to whisper_full stays valid for the whole call.
  std::string vadModelPath_;
  // 1 means greedy decoding; 2 to WHISPER_MAX_BEAM_SIZE means beam search.
  int beamSize_;
  // Text whose style Whisper copies. Empty means none.
  std::string initialPrompt_;
  // True once the caller has asked for this transcription to stop.
  StopFlag stopFlag_;
  std::vector<std::string> segments_;

  bool stopped() const { return stopFlag_->load(std::memory_order_acquire); }
};

class WhisperModel : public Napi::ObjectWrap<WhisperModel> {
 public:
  static Napi::Object Init(Napi::Env env, Napi::Object exports);
  WhisperModel(const Napi::CallbackInfo& info);
  ~WhisperModel();

  whisper_context* ctx() { return ctx_; }
  std::timed_mutex& mutex() { return mu_; }
  void incInflight() { inflight_.fetch_add(1, std::memory_order_acq_rel); }
  void decInflight() { inflight_.fetch_sub(1, std::memory_order_acq_rel); }

 private:
  whisper_context* ctx_ = nullptr;
  std::timed_mutex mu_;
  std::atomic<int> inflight_{0};

  Napi::Value Free(const Napi::CallbackInfo& info);
  Napi::Value Transcribe(const Napi::CallbackInfo& info);
};

// ---------------- WhisperModel ----------------

WhisperModel::WhisperModel(const Napi::CallbackInfo& info)
    : Napi::ObjectWrap<WhisperModel>(info) {
  Napi::Env env = info.Env();
  if (info.Length() < 1 || !info[0].IsString()) {
    Napi::TypeError::New(env, "loadModel(path: string) requires a string path")
        .ThrowAsJavaScriptException();
    return;
  }

  std::string path = info[0].As<Napi::String>().Utf8Value();
  whisper_context_params params = whisper_context_default_params();
  // params.use_gpu defaults to true; whisper.cpp falls back to CPU if no GPU.

  ctx_ = whisper_init_from_file_with_params(path.c_str(), params);
  if (ctx_ == nullptr) {
    Napi::Error::New(env,
                     "whisper_init_from_file_with_params failed for: " + path)
        .ThrowAsJavaScriptException();
  }
}

WhisperModel::~WhisperModel() {
  // By the time the destructor runs, no JS references exist (Napi::ObjectWrap
  // semantics) and no in-flight worker can hold a Persistent ref to us. So
  // inflight_ MUST be zero. Defensive check below avoids a use-after-free if
  // an unforeseen lifecycle bug ever leaves a worker in flight; we leak the
  // ctx in that case, which is preferable to a crash.
  if (inflight_.load(std::memory_order_acquire) == 0 && ctx_ != nullptr) {
    whisper_free(ctx_);
    ctx_ = nullptr;
  }
}

Napi::Value WhisperModel::Free(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (inflight_.load(std::memory_order_acquire) != 0) {
    Napi::Error::New(env,
                     "WhisperModel busy: free() called while transcribe() is "
                     "in flight. Await all pending transcribe() promises "
                     "before calling free().")
        .ThrowAsJavaScriptException();
    return env.Undefined();
  }
  std::lock_guard<std::timed_mutex> lock(mu_);
  if (ctx_ != nullptr) {
    whisper_free(ctx_);
    ctx_ = nullptr;
  }
  return env.Undefined();
}

Napi::Value WhisperModel::Transcribe(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  Napi::HandleScope scope(env);

  if (ctx_ == nullptr) {
    Napi::Error::New(env, "WhisperModel has been freed")
        .ThrowAsJavaScriptException();
    return env.Undefined();
  }
  if (info.Length() < 1 || !info[0].IsTypedArray()) {
    Napi::TypeError::New(
        env, "transcribe(pcm: Float32Array, opts?) requires a Float32Array")
        .ThrowAsJavaScriptException();
    return env.Undefined();
  }
  Napi::TypedArray ta = info[0].As<Napi::TypedArray>();
  if (ta.TypedArrayType() != napi_float32_array) {
    Napi::TypeError::New(env, "pcm must be a Float32Array")
        .ThrowAsJavaScriptException();
    return env.Undefined();
  }
  Napi::Float32Array f32 = ta.As<Napi::Float32Array>();

  // ElementLength is the float count, NOT byte count. Copy into a heap vector
  // so the JS-managed buffer can be GC'd before Execute() runs.
  const float* src = f32.Data();
  const size_t n = f32.ElementLength();
  std::vector<float> pcm(src, src + n);

  std::string language;
  bool translate = false;
  std::string vadModelPath;
  int beamSize = 1;
  std::string initialPrompt;
  Napi::Function onStart;
  if (info.Length() >= 2 && info[1].IsObject()) {
    Napi::Object opts = info[1].As<Napi::Object>();
    if (opts.Has("language") && opts.Get("language").IsString()) {
      language = opts.Get("language").As<Napi::String>().Utf8Value();
    }
    if (opts.Has("translate") && opts.Get("translate").IsBoolean()) {
      translate = opts.Get("translate").As<Napi::Boolean>().Value();
    }
    if (opts.Has("vadModelPath") && !opts.Get("vadModelPath").IsUndefined()) {
      Napi::Value v = opts.Get("vadModelPath");
      if (!v.IsString() || v.As<Napi::String>().Utf8Value().empty()) {
        Napi::TypeError::New(env, "vadModelPath must be a non-empty string")
            .ThrowAsJavaScriptException();
        return env.Undefined();
      }
      vadModelPath = v.As<Napi::String>().Utf8Value();
    }
    if (opts.Has("beamSize") && !opts.Get("beamSize").IsUndefined()) {
      // Checked here, on the JS thread, so a bad value throws a TypeError
      // the caller can catch instead of reaching the worker.
      Napi::Value v = opts.Get("beamSize");
      double d = v.IsNumber() ? v.As<Napi::Number>().DoubleValue() : 0;
      // The range check comes first and is written so NaN fails it: casting
      // NaN or a huge double to int is undefined behavior.
      if (!(d >= 1 && d <= WHISPER_MAX_BEAM_SIZE) || d != std::floor(d)) {
        Napi::TypeError::New(env, "beamSize must be a whole number from 1 to " +
                                      std::to_string(WHISPER_MAX_BEAM_SIZE))
            .ThrowAsJavaScriptException();
        return env.Undefined();
      }
      beamSize = static_cast<int>(d);
    }
    if (opts.Has("initialPrompt") && !opts.Get("initialPrompt").IsUndefined()) {
      Napi::Value v = opts.Get("initialPrompt");
      if (!v.IsString()) {
        Napi::TypeError::New(env, "initialPrompt must be a string")
            .ThrowAsJavaScriptException();
        return env.Undefined();
      }
      initialPrompt = v.As<Napi::String>().Utf8Value();
    }
    if (opts.Has("onStart") && !opts.Get("onStart").IsUndefined()) {
      Napi::Value v = opts.Get("onStart");
      if (!v.IsFunction()) {
        Napi::TypeError::New(env, "onStart must be a function")
            .ThrowAsJavaScriptException();
        return env.Undefined();
      }
      onStart = v.As<Napi::Function>();
    }
  }

  // Called before the worker exists. When onStart throws, this call ends here
  // with that error, and there is nothing to clean up.
  StopFlag stopFlag = std::make_shared<std::atomic<bool>>(false);
  if (!onStart.IsEmpty()) {
    onStart.Call({Napi::Function::New(
        env,
        [stopFlag](const Napi::CallbackInfo&) {
          stopFlag->store(true, std::memory_order_release);
        },
        "stop")});
  }

  Napi::Promise::Deferred deferred = Napi::Promise::Deferred::New(env);

  // Persistent reference to `this` keeps the JS WhisperModel object alive
  // across the async boundary even if JS drops all other refs.
  Napi::ObjectReference modelRef =
      Napi::Persistent(info.This().As<Napi::Object>());

  auto* worker =
      new TranscribeWorker(env, deferred, std::move(modelRef), this,
                           std::move(pcm), std::move(language), translate,
                           std::move(vadModelPath), beamSize,
                           std::move(initialPrompt), std::move(stopFlag));
  worker->Queue();
  return deferred.Promise();
}

Napi::Object WhisperModel::Init(Napi::Env env, Napi::Object exports) {
  Napi::Function func = DefineClass(env, "WhisperModel", {
    InstanceMethod("transcribe", &WhisperModel::Transcribe),
    InstanceMethod("free", &WhisperModel::Free),
  });
  exports.Set("WhisperModel", func);
  return exports;
}

// ---------------- TranscribeWorker ----------------

TranscribeWorker::TranscribeWorker(Napi::Env env,
                                   Napi::Promise::Deferred deferred,
                                   Napi::ObjectReference modelRef,
                                   WhisperModel* model,
                                   std::vector<float> pcm,
                                   std::string language,
                                   bool translate,
                                   std::string vadModelPath,
                                   int beamSize,
                                   std::string initialPrompt,
                                   StopFlag stopFlag)
    : Napi::AsyncWorker(env),
      deferred_(deferred),
      modelRef_(std::move(modelRef)),
      model_(model),
      pcm_(std::move(pcm)),
      language_(std::move(language)),
      translate_(translate),
      vadModelPath_(std::move(vadModelPath)),
      beamSize_(beamSize),
      initialPrompt_(std::move(initialPrompt)),
      stopFlag_(std::move(stopFlag)) {
  model_->incInflight();
}

TranscribeWorker::~TranscribeWorker() {
  model_->decInflight();
  // modelRef_ is reset by ObjectReference's destructor on the JS thread.
}

void TranscribeWorker::Execute() {
  // Serialize calls on the same context. whisper_full mutates ctx state, so
  // two concurrent calls would race. A call that is stopped while it waits
  // gives up its place.
  std::unique_lock<std::timed_mutex> lock(model_->mutex(), std::defer_lock);
  while (!lock.try_lock_for(STOP_CHECK_INTERVAL)) {
    if (stopped()) {
      SetError(STOPPED_MESSAGE);
      return;
    }
  }
  whisper_context* ctx = model_->ctx();
  if (ctx == nullptr) {
    SetError("WhisperModel was freed before transcribe could run");
    return;
  }

  // Beam search keeps several candidate transcripts and picks the likeliest,
  // which repeats itself less than greedy decoding does.
  whisper_full_params params = whisper_full_default_params(
      beamSize_ > 1 ? WHISPER_SAMPLING_BEAM_SEARCH : WHISPER_SAMPLING_GREEDY);
  if (beamSize_ > 1) {
    params.beam_search.beam_size = beamSize_;
  }
  // Voice detection drops the silence before decoding. Whisper tends to
  // make up text, often one phrase over and over, for silent stretches.
  if (!vadModelPath_.empty()) {
    params.vad = true;
    params.vad_model_path = vadModelPath_.c_str();
    params.vad_params.threshold = VAD_THRESHOLD;
    params.vad_params.min_speech_duration_ms = VAD_MIN_SPEECH_MS;
    params.vad_params.speech_pad_ms = VAD_SPEECH_PAD_MS;
  }
  if (!initialPrompt_.empty()) {
    params.initial_prompt = initialPrompt_.c_str();
  }
  params.print_progress = false;
  params.print_realtime = false;
  params.print_timestamps = false;
  params.print_special = false;
  params.translate = translate_;
  params.language = language_.empty() ? "auto" : language_.c_str();
  // whisper.cpp asks this after each run of its encoder and its decoder, and
  // returns early when the answer is true. The worker holds the flag until
  // after the call.
  params.abort_callback = [](void* flag) {
    return static_cast<std::atomic<bool>*>(flag)->load(std::memory_order_acquire);
  };
  params.abort_callback_user_data = stopFlag_.get();

  // whisper_full takes the sample count as int. With 16 kHz mono float32 input
  // INT_MAX samples is ~37 hours, so this is unlikely to fire in practice, but
  // a silent narrowing cast would be undefined behavior if it ever did. The
  // ffmpeg layer also enforces a byte cap that translates to a much smaller
  // sample count by default; this is the last-line defense.
  if (pcm_.size() > static_cast<size_t>(std::numeric_limits<int>::max())) {
    SetError("audio length " + std::to_string(pcm_.size()) +
             " samples exceeds whisper_full's int sample-count limit");
    return;
  }
  int n_samples = static_cast<int>(pcm_.size());

  // Voice detection comes first inside whisper_full, and does not ask.
  if (stopped()) {
    SetError(STOPPED_MESSAGE);
    return;
  }
  int rc = whisper_full(ctx, params, pcm_.data(), n_samples);
  if (stopped()) {
    SetError(STOPPED_MESSAGE);
    return;
  }
  if (rc != 0) {
    SetError("whisper_full returned non-zero status " + std::to_string(rc));
    return;
  }

  int n = whisper_full_n_segments(ctx);
  segments_.reserve(static_cast<size_t>(n));
  for (int i = 0; i < n; ++i) {
    const char* text = whisper_full_get_segment_text(ctx, i);
    if (text != nullptr) {
      segments_.emplace_back(text); // copies into std::string
    }
  }
}

void TranscribeWorker::OnOK() {
  Napi::Env env = Env();
  Napi::HandleScope scope(env);
  Napi::Array arr = Napi::Array::New(env, segments_.size());
  for (size_t i = 0; i < segments_.size(); ++i) {
    arr.Set(static_cast<uint32_t>(i), Napi::String::New(env, segments_[i]));
  }
  deferred_.Resolve(arr);
}

void TranscribeWorker::OnError(const Napi::Error& err) {
  deferred_.Reject(err.Value());
}

// ---------------- module init ----------------

Napi::Object InitAll(Napi::Env env, Napi::Object exports) {
  WhisperModel::Init(env, exports);
  return exports;
}

NODE_API_MODULE(whisper_addon, InitAll)
