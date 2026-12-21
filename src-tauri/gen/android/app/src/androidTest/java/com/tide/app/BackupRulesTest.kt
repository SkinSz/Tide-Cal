package com.tide.app

import android.content.Context
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.Test
import org.xmlpull.v1.XmlPullParser

/** TD-149 WP 5: the installed manifest switches Google backup off and points at rules that exclude everything. */
class BackupRulesTest {
    private val ctx: Context = InstrumentationRegistry.getInstrumentation().targetContext

    @Test fun manifestHasAllowBackupFalseAndDataExtractionRules() {
        val p = ctx.assets.openXmlResourceParser("AndroidManifest.xml")
        var allow: Boolean? = null; var rulesRes = 0
        while (p.next() != XmlPullParser.END_DOCUMENT) {
            if (p.eventType == XmlPullParser.START_TAG && p.name == "application") {
                for (i in 0 until p.attributeCount) when (p.getAttributeName(i)) {
                    "allowBackup" -> allow = p.getAttributeBooleanValue(i, true)
                    "dataExtractionRules" -> rulesRes = p.getAttributeResourceValue(i, 0)
                    "fullBackupContent" -> fail("fullBackupContent must not be set (minSdk 31)")
                }
            }
        }
        assertEquals("android:allowBackup", false, allow)
        assertEquals("android:dataExtractionRules points at res/xml/data_extraction_rules", ctx.resources.getIdentifier("data_extraction_rules", "xml", ctx.packageName), rulesRes)
        assertNotEquals(0, rulesRes)
    }

    @Test fun rulesExcludeEveryDomainFromBothCloudBackupAndDeviceTransfer() {
        val p = ctx.resources.getXml(ctx.resources.getIdentifier("data_extraction_rules", "xml", ctx.packageName))
        val domains = listOf("root", "file", "database", "sharedpref", "external", "device_root", "device_file", "device_database", "device_sharedpref")
        val seen = HashMap<String, MutableSet<String>>(); var section = ""
        while (p.next() != XmlPullParser.END_DOCUMENT) {
            if (p.eventType != XmlPullParser.START_TAG) continue
            when (p.name) {
                "cloud-backup", "device-transfer" -> section = p.name
                "exclude" -> seen.getOrPut(section) { HashSet() }.add(p.getAttributeValue(null, "domain"))
                "include" -> fail("no <include> allowed in $section")
            }
        }
        for (s in listOf("cloud-backup", "device-transfer")) assertEquals(s, domains.toSet(), seen[s])
    }
}
