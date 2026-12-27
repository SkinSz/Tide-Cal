package com.tide.app;

import android.os.ParcelFileDescriptor;

/** Binder interface of CoreService (process ":core"). TD-149 WP 3. */
interface ICore {
    /** A connected socket-pair end speaking the NDJSON protocol. Throws IllegalStateException("BUSY") while another channel is open. */
    ParcelFileDescriptor openChannel();
    /** 0 stopped, 1 starting, 2 ready, 3 syncing. */
    int state();
    int corePid();
    /** Close the core's input; the service ends the core process if it does not exit by itself. */
    void requestStop();
    /** Background job entry (WP 3b); returns when the sync is done or the budget is spent. */
    void headlessSync(int budgetSeconds);
}
