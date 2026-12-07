#include <arpa/inet.h>
#include <poll.h>
#include <rack.hpp>
#include <unistd.h>

#include <array>
#include <atomic>
#include <chrono>
#include <cstring>
#include <mutex>
#include <set>
#include <thread>

using namespace rack;
using Clock = std::chrono::steady_clock;
constexpr int Count = 4;
constexpr int Slots = 2 * Count;
constexpr int ListenPort = 3333;
enum Kind { Off, CV, Gate, Trigger, Gain };

static std::string field(json_t *object, const char *key) {
  const char *s = json_string_value(json_object_get(object, key));
  return s ? s : "";
}
static int kindOf(const std::string &name) {
  if (name == "cv")
    return CV;
  if (name == "gate")
    return Gate;
  if (name == "trigger")
    return Trigger;
  if (name == "gain")
    return Gain;
  return Off;
}
struct Slot {
  std::string id, name, kind;
  bool active = false;
};
using Layout = std::array<Slot, Slots>;
struct View {
  std::string project, status = "Offline";
  Layout layout;
};

// Rack cable IDs index the two banks independently. Retired slots keep their
// owner.
static void reconcile(Layout &layout,
                      const std::vector<std::pair<int, Slot>> &ports,
                      json_t *unavailable) {
  for (auto &slot : layout)
    slot.active = false;
  for (auto &entry : ports) {
    int first = entry.first;
    const auto &port = entry.second;
    int match = -1, empty = -1;
    for (int i = first; i < first + Count; ++i) {
      if (layout[i].id == port.id && layout[i].kind == port.kind)
        match = i;
      if (layout[i].id.empty() && empty < 0)
        empty = i;
    }
    if (match < 0)
      match = empty;
    if (match >= 0)
      layout[match] = port;
    else
      json_array_append_new(unavailable, json_string(port.id.c_str()));
  }
}
static bool readPorts(json_t *array, std::vector<std::pair<int, Slot>> &ports) {
  if (!json_is_array(array) || json_array_size(array) > Slots)
    return false;
  int ins = 0, outs = 0;
  std::set<std::string> ids;
  size_t i;
  json_t *obj;
  json_array_foreach(array, i, obj) {
    Slot slot;
    slot.id = field(obj, "id");
    slot.name = field(obj, "name");
    slot.kind = field(obj, "kind");
    slot.active = true;
    const std::string dir = field(obj, "dir");
    if (slot.id.empty() || slot.id.size() > 48 || slot.name.empty() ||
        slot.name.size() > 128 || !ids.insert(slot.id).second ||
        !kindOf(slot.kind))
      return false;
    if (dir == "in") {
      if (++ins > Count || slot.kind == "gain")
        return false;
    } else if (dir == "out") {
      if (++outs > Count)
        return false;
    } else
      return false;
    ports.emplace_back(dir == "in" ? 0 : Count, slot);
  }
  return true;
}

// This prototype uses single OSC messages with one padded JSON string argument.
// Master gain uses the Host's independent OSC float32 format.
static void appendString(std::string &bytes, const std::string &value) {
  bytes += value;
  bytes.resize((bytes.size() + 4) & ~size_t(3), 0);
}
static bool readString(const char *bytes, size_t size, size_t &pos,
                       std::string &result) {
  if (pos >= size)
    return false;
  const char *end =
      static_cast<const char *>(memchr(bytes + pos, 0, size - pos));
  if (!end)
    return false;
  result.assign(bytes + pos, end - (bytes + pos));
  pos = (size_t(end - bytes) + 4) & ~size_t(3);
  return pos <= size;
}
struct Bridge : engine::Module {
  std::mutex guard;
  View view;
  std::atomic<bool> armed{false}, stop{false};
  std::array<std::atomic<int>, Slots> modes{};
  std::array<std::atomic<float>, Count> incoming{}, wanted{};
  std::array<std::atomic<uint32_t>, Count> recorded{}, events{};
  std::atomic<float> gain{1.f};
  std::atomic<unsigned> resetEpoch{0};
  std::thread network;
  // DSP thread only
  std::array<dsp::SchmittTrigger, Count> edges;
  std::array<uint32_t, Count> consumed{};
  std::array<float, Count> pulseTime{};
  unsigned dspEpoch = 0;
  // Network thread only
  std::string run, peerId;
  uint16_t sourcePort = 0;
  json_int_t sequence = -1, replySequence = 0;
  std::array<json_int_t, Count> previous{};
  Clock::time_point heard;

  Bridge() {
    config(1, Count, Count, 0);
    configButton(0, "连接 PNDS 工程");
    for (int i = 0; i < Slots; ++i)
      modes[i] = Off;
    for (int i = 0; i < Count; ++i) {
      configInput(i, "PNDS return");
      configOutput(i, "PNDS control");
      incoming[i] = 0;
      wanted[i] = 0;
      recorded[i] = 0;
      events[i] = 0;
    }
    peerId = std::to_string(random::u64());
    network = std::thread([this] { listenLoop(); });
  }
  ~Bridge() {
    stop = true;
    if (network.joinable())
      network.join();
  }
  View snapshot() {
    std::lock_guard<std::mutex> lock(guard);
    return view;
  }
  void status(const std::string &s) {
    std::lock_guard<std::mutex> lock(guard);
    view.status = s;
  }
  json_t *dataToJson() override {
    View saved = snapshot();
    json_t *slots = json_array();
    for (const Slot &s : saved.layout)
      json_array_append_new(
          slots, json_pack("{s:s,s:s,s:s}", "id", s.id.c_str(), "name",
                           s.name.c_str(), "kind", s.kind.c_str()));
    return json_pack("{s:i,s:s,s:o}", "version", 1, "project",
                     saved.project.c_str(), "slots", slots);
  }
  void dataFromJson(json_t *data) override {
    auto slots = json_object_get(data, "slots");
    const auto project = field(data, "project");
    if (project.empty() || json_array_size(slots) != Slots)
      return;
    std::lock_guard<std::mutex> lock(guard);
    view.project = project;
    for (int i = 0; i < Slots; ++i) {
      auto obj = json_array_get(slots, i);
      Slot &s = view.layout[i];
      s.id = field(obj, "id");
      s.name = field(obj, "name");
      s.kind = field(obj, "kind");
      s.active = false;
    }
    armed = true;
  }
  void offline() {
    run.clear();
    previous.fill(-1);
    sequence = -1;
    for (auto &mode : modes)
      if (mode.load() != Gain)
        mode = Off;
    ++resetEpoch;
    status("Waiting for project");
  }
  void listenLoop() {
    int fd = -1;
    while (!stop) {
      if (!armed) {
        std::this_thread::sleep_for(std::chrono::milliseconds(25));
        continue;
      }
      if (fd < 0) {
        sockaddr_in addr{};
        addr.sin_family = AF_INET;
        addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        addr.sin_port = htons(ListenPort);
        fd = socket(AF_INET, SOCK_DGRAM, 0);
        if (fd < 0 ||
            bind(fd, reinterpret_cast<sockaddr *>(&addr), sizeof(addr)) < 0) {
          if (fd >= 0)
            ::close(fd);
          fd = -1;
          status("Port 3333 unavailable");
          std::this_thread::sleep_for(std::chrono::milliseconds(200));
          continue;
        }
        offline();
      }
      pollfd p{fd, POLLIN, 0};
      if (poll(&p, 1, 20) > 0 && (p.revents & POLLIN)) {
        char bytes[8192];
        sockaddr_in from{};
        socklen_t len = sizeof(from);
        ssize_t size = recvfrom(fd, bytes, sizeof(bytes), 0,
                                reinterpret_cast<sockaddr *>(&from), &len);
        if (size > 0 && size < ssize_t(sizeof(bytes)) &&
            from.sin_addr.s_addr == htonl(INADDR_LOOPBACK))
          receive(fd, from, bytes, size);
      }
      if (!run.empty() && Clock::now() - heard > std::chrono::seconds(1))
        offline();
    }
    if (fd >= 0)
      ::close(fd);
  }
  void receive(int fd, const sockaddr_in &from, const char *data, size_t size) {
    std::string addr, tags, body;
    size_t pos = 0;
    if (!readString(data, size, pos, addr) ||
        !readString(data, size, pos, tags))
      return;
    if (addr == "/pnds/v1/master/gain" && tags == ",f" && size == pos + 4) {
      uint32_t bits;
      memcpy(&bits, data + pos, 4);
      bits = ntohl(bits);
      float v;
      memcpy(&v, &bits, 4);
      if (v >= 0 && v <= 1)
        gain = v;
      return;
    }
    if (addr != "/score/rack/v1/frame" || tags != ",s" ||
        !readString(data, size, pos, body) || pos != size)
      return;
    json_t *frame =
        json_loadb(body.data(), body.size(), JSON_REJECT_DUPLICATES, nullptr);
    if (!frame)
      return;
    handleFrame(fd, from, frame);
    json_decref(frame);
  }
  void handleFrame(int fd, const sockaddr_in &from, json_t *frame) {
    const auto project = field(frame, "project"), offered = field(frame, "run");
    auto n = json_object_get(frame, "n"),
         values = json_object_get(frame, "values");
    bool first = run.empty();
    if (project.empty() || project.size() > 128 || offered.empty() ||
        offered.size() > 64 || !json_is_integer(n) ||
        json_integer_value(n) <= sequence || !json_is_object(values))
      return;
    if (!first && (offered != run || from.sin_port != sourcePort))
      return;
    std::vector<std::pair<int, Slot>> ports;
    if (!readPorts(json_object_get(frame, "ports"), ports))
      return;
    Layout slots;
    json_t *unavailable = json_array();
    {
      std::lock_guard<std::mutex> lock(guard);
      if (!view.project.empty() && view.project != project) {
        json_decref(unavailable);
        return;
      }
      view.project = project;
      reconcile(view.layout, ports, unavailable);
      view.status = "Connected";
      slots = view.layout;
    }
    run = offered;
    sourcePort = from.sin_port;
    sequence = json_integer_value(n);
    heard = Clock::now();
    json_t *returns = json_object();
    for (int i = 0; i < Slots; ++i) {
      auto &slot = slots[i];
      int mode = slot.active ? kindOf(slot.kind) : Off;
      if (i < Count) {
        modes[i] = mode;
        if (mode != Off)
          json_object_set_new(returns, slot.id.c_str(),
                              mode == Trigger ? json_integer(recorded[i].load())
                                              : json_real(incoming[i].load()));
      } else {
        int lane = i - Count;
        json_t *v = json_object_get(values, slot.id.c_str());
        if (mode == Trigger) {
          json_int_t count = json_integer_value(v);
          if (previous[lane] >= 0 && count > previous[lane])
            events[lane].fetch_add(
                std::min<json_int_t>(32, count - previous[lane]));
          previous[lane] = count;
        } else
          previous[lane] = -1;
        wanted[lane] = clamp(float(json_number_value(v)), -10.f, 10.f);
        modes[i] = mode;
      }
    }
    json_t *response = json_pack("{s:s,s:s,s:I,s:o,s:o}", "run", run.c_str(),
                                 "peer", peerId.c_str(), "n", ++replySequence,
                                 "values", returns, "unavailable", unavailable);
    char *json = json_dumps(response, JSON_COMPACT | JSON_ENSURE_ASCII);
    json_decref(response);
    if (json) {
      std::string bytes;
      appendString(bytes, "/score/rack/v1/return");
      appendString(bytes, ",s");
      appendString(bytes, json);
      free(json);
      sendto(fd, bytes.data(), bytes.size(), 0,
             reinterpret_cast<const sockaddr *>(&from), sizeof(from));
    }
  }
  void process(const ProcessArgs &args) override {
    if (!armed.load() && params[0].getValue() > 0.5f)
      armed = true;
    const unsigned epoch = resetEpoch.load();
    for (int i = 0; i < Count; ++i) {
      const float v = inputs[i].getVoltage();
      const bool edge = edges[i].process(v, .1f, 1.f);
      const int in = modes[i].load(), out = modes[Count + i].load();
      if (in == Trigger && edge)
        ++recorded[i];
      incoming[i] = in == Gate ? (edges[i].isHigh() ? 10.f : 0.f) : v;
      float result = 0;
      if (epoch != dspEpoch || out != Trigger) {
        consumed[i] = events[i].load();
        pulseTime[i] = 0;
      }
      if (out == Trigger) {
        if (pulseTime[i] <= 0 && consumed[i] != events[i].load()) {
          ++consumed[i];
          pulseTime[i] = .002f;
        }
        result = pulseTime[i] > .001f ? 10.f : 0.f;
        pulseTime[i] -= args.sampleTime;
      } else if (out == Gain)
        result = 10.f * gain.load();
      else if (out != Off)
        result = wanted[i].load();
      outputs[i].setVoltage(result);
    }
    dspEpoch = epoch;
  }
};

struct ConnectSwitch : app::Switch {
  ConnectSwitch() { momentary = true; }
};

struct BridgeWidget : app::ModuleWidget {
  ConnectSwitch *connectSwitch;
  std::array<app::PortWidget *, Slots> jacks;
  View visibleState;
  BridgeWidget(Bridge *bridge) {
    setModule(bridge);
    box.size = Vec(240, RACK_GRID_HEIGHT);
    connectSwitch = createParam<ConnectSwitch>(Vec(15, 141), bridge, 0);
    connectSwitch->box.size = Vec(210, 64);
    addParam(connectSwitch);
    for (int i = 0; i < Count; ++i) {
      float y = 112 + 63 * i;
      jacks[i] = createInputCentered<PJ301MPort>(Vec(26, y), bridge, i);
      addInput(jacks[i]);
      jacks[Count + i] =
          createOutputCentered<PJ301MPort>(Vec(214, y), bridge, i);
      addOutput(jacks[Count + i]);
    }
    step();
  }
  void step() override {
    auto *bridge = getModule<Bridge>();
    if (bridge)
      visibleState = bridge->snapshot();
    for (int i = 0; i < Slots; ++i)
      jacks[i]->setVisible(!visibleState.layout[i].id.empty());
    connectSwitch->setVisible(visibleState.project.empty());
    ModuleWidget::step();
  }
  void draw(const DrawArgs &a) override {
    auto vg = a.vg;
    auto rect = [&](float x, float y, float w, float h, NVGcolor c) {
      nvgBeginPath(vg);
      nvgRoundedRect(vg, x, y, w, h, 4);
      nvgFillColor(vg, c);
      nvgFill(vg);
    };
    auto font =
        APP->window->loadFont(asset::system("res/fonts/NotoSansSC-Medium.otf"));
    nvgFontFaceId(vg, font ? font->handle : APP->window->uiFont->handle);
    auto label = [&](float x, float y, const std::string &s, float size,
                     NVGcolor c, int align = NVG_ALIGN_LEFT) {
      nvgFontSize(vg, size);
      nvgTextAlign(vg, align | NVG_ALIGN_MIDDLE);
      nvgFillColor(vg, c);
      nvgText(vg, x, y, s.c_str(), nullptr);
    };
    auto ink = nvgRGB(223, 236, 224), green = nvgRGB(145, 222, 171),
         muted = nvgRGB(143, 164, 164);
    rect(0, 0, 240, RACK_GRID_HEIGHT, nvgRGB(31, 44, 45));
    label(14, 26, "PNDS   /   RACK", 19, ink);
    if (visibleState.project.empty()) {
      rect(15, 141, 210, 64, nvgRGB(62, 91, 79));
      label(120, 172, "连接 PNDS 工程", 18, ink, NVG_ALIGN_CENTER);
      if (visibleState.status != "Offline")
        label(120, 225, visibleState.status, 13, muted, NVG_ALIGN_CENTER);
    } else {
      label(14, 51, visibleState.project + "   ·   " + visibleState.status, 12,
            muted);
      label(15, 78, "IN", 13, green);
      label(225, 78, "OUT", 13, green, NVG_ALIGN_RIGHT);
      for (int i = 0; i < Slots; ++i) {
        auto &s = visibleState.layout[i];
        if (s.id.empty())
          continue;
        float y = 112 + 63 * (i % Count), x = i < Count ? 45 : 195;
        int align = i < Count ? NVG_ALIGN_LEFT : NVG_ALIGN_RIGHT;
        nvgSave(vg);
        nvgScissor(vg, i < Count ? 43 : 121, y - 15, 76, 45);
        label(x, y, s.name, 13, ink, align);
        label(x, y + 18,
              (!s.active && visibleState.status == "Connected") ? "retired"
                                                                : s.kind,
              10, muted, align);
        nvgRestore(vg);
      }
    }
    ModuleWidget::draw(a);
  }
};
Model *bridgeModel = createModel<Bridge, BridgeWidget>("Bridge4");
void init(Plugin *plugin) { plugin->addModel(bridgeModel); }
