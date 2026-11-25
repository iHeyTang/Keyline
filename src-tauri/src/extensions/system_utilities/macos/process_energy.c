#include <stdbool.h>
#include <stdint.h>
#include <sys/resource.h>
#include <libproc.h>

bool keyline_read_process_energy(int pid, uint64_t *started, uint64_t *nanojoules) {
#if defined(__arm64__) && defined(RUSAGE_INFO_V6)
    struct rusage_info_v6 usage = {0};
    if (proc_pid_rusage(pid, RUSAGE_INFO_V6, (rusage_info_t *)&usage) == 0) {
        *started = usage.ri_proc_start_abstime;
        *nanojoules = usage.ri_energy_nj;
        return true;
    }
#endif
    return false;
}
