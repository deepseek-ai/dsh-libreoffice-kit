// Executes Core's printer-discovery functions against a SAL backend that rejects system access.
#include <cstdlib>
#include <iostream>
#include <memory>
#include <stdexcept>
#include <string>
#include <vector>

using OUString = std::string;
struct SalPrinterQueueInfo { OUString maPrinterName; };
struct ImplPrnQueueData { std::unique_ptr<SalPrinterQueueInfo> mpSalQueueInfo; };
struct ImplPrnQueueList { std::vector<ImplPrnQueueData> m_aQueueInfos; };

struct SalInstance {
    void GetPrinterQueueInfo(ImplPrnQueueList&) { throw std::runtime_error("physical queue discovery"); }
    OUString GetDefaultPrinter() { throw std::runtime_error("system default printer lookup"); }
};
struct ImplSVData {
    SalInstance* mpDefInst;
    struct { std::unique_ptr<ImplPrnQueueList> mpPrinterQueueList; } maGDIData;
};
static SalInstance backend;
static ImplSVData state{ &backend, {} };
static ImplSVData* ImplGetSVData() { return &state; }
static SalInstance* GetSalInstance() { return &backend; }
static void ImplDeletePrnQueueList() { state.maGDIData.mpPrinterQueueList.reset(); }
enum class DataChangedEventType { PRINTER };
struct DataChangedEvent { explicit DataChangedEvent(DataChangedEventType) {} };
struct Application {
    static void ImplCallEventListenersApplicationDataChanged(const DataChangedEvent*) {}
    static void NotifyAllWindows(const DataChangedEvent&) {}
};
static Application* GetpApp() { return nullptr; }
struct Printer {
    static OUString GetDefaultPrinterName();
    static void updatePrinters();
};

#include "printer-policy.inc"

int main(int argc, char** argv)
{
    if (argc != 2) return 2;
    try {
        const std::string scenario = argv[1];
        if (scenario == "initial") {
            ImplInitPrnQueueList();
            if (!state.maGDIData.mpPrinterQueueList || !state.maGDIData.mpPrinterQueueList->m_aQueueInfos.empty()) return 3;
        } else if (scenario == "default") {
            if (!Printer::GetDefaultPrinterName().empty()) return 4;
        } else if (scenario == "refresh") {
            state.maGDIData.mpPrinterQueueList = std::make_unique<ImplPrnQueueList>();
            const auto* queue = state.maGDIData.mpPrinterQueueList.get();
            Printer::updatePrinters();
            Printer::updatePrinters();
            if (state.maGDIData.mpPrinterQueueList.get() != queue || !queue->m_aQueueInfos.empty()) return 5;
        } else if (scenario == "refresh-before-init") {
            Printer::updatePrinters();
            if (state.maGDIData.mpPrinterQueueList) return 6;
        } else return 2;
    } catch (const std::runtime_error& error) {
        std::cerr << error.what() << '\n';
        return 17;
    }
    return 0;
}
