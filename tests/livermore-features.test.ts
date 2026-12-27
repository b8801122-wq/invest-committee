import { describe, expect, it } from "vitest";
import {
  diff13fQuarters,
  parse13fInfoTableXml,
  resolveSuperinvestorQuery,
} from "../src/domain/sec-13f.js";
import { extractSecFilingsSignals, parseForm4Xml } from "../src/domain/sec-edgar.js";
import { matchTwDirectoryEntries } from "../src/domain/tw-open-intel.js";

describe("Livermore-inspired L2/L3/L4 features", () => {
  it("parses SEC Form 4 XML open-market buys/sells vs option exercises and detects cluster buy + 13D/13G", () => {
    const buyXml1 = `
      <ownershipDocument>
        <reportingOwner>
          <reportingOwnerId><rptOwnerName>Smith Alice</rptOwnerName></reportingOwnerId>
          <reportingOwnerRelationship><isOfficer>1</isOfficer><officerTitle>Chief Executive Officer</officerTitle></reportingOwnerRelationship>
        </reportingOwner>
        <nonDerivativeTable>
          <nonDerivativeTransaction>
            <transactionDate><value>2026-12-20</value></transactionDate>
            <transactionCoding><transactionCode>P</transactionCode></transactionCoding>
            <transactionAmounts>
              <transactionShares><value>10000</value></transactionShares>
              <transactionPricePerShare><value>50.5</value></transactionPricePerShare>
            </transactionAmounts>
          </nonDerivativeTransaction>
          <nonDerivativeTransaction>
            <transactionDate><value>2026-12-20</value></transactionDate>
            <transactionCoding><transactionCode>M</transactionCode></transactionCoding>
            <transactionAmounts>
              <transactionShares><value>2000</value></transactionShares>
              <transactionPricePerShare><value>10</value></transactionPricePerShare>
            </transactionAmounts>
          </nonDerivativeTransaction>
        </nonDerivativeTable>
      </ownershipDocument>`;

    const buyXml2 = `
      <ownershipDocument>
        <reportingOwner>
          <reportingOwnerId><rptOwnerName>Chen Bob</rptOwnerName></reportingOwnerId>
          <reportingOwnerRelationship><isDirector>1</isDirector></reportingOwnerRelationship>
        </reportingOwner>
        <nonDerivativeTable>
          <nonDerivativeTransaction>
            <transactionDate><value>2026-12-21</value></transactionDate>
            <transactionCoding><transactionCode>P</transactionCode></transactionCoding>
            <transactionAmounts>
              <transactionShares><value>5000</value></transactionShares>
              <transactionPricePerShare><value>51</value></transactionPricePerShare>
            </transactionAmounts>
          </nonDerivativeTransaction>
        </nonDerivativeTable>
      </ownershipDocument>`;

    const t1 = parseForm4Xml(buyXml1, "2026-12-20", "https://sec.gov/f1");
    const t2 = parseForm4Xml(buyXml2, "2026-12-21", "https://sec.gov/f2");

    expect(t1).toHaveLength(2);
    expect(t1[0]!.action).toBe("公開市場買進");
    expect(t1[0]!.value_usd).toBe(505000);
    expect(t1[1]!.action).toBe("選擇權/RSU");

    const signals = extractSecFilingsSignals(
      {
        cik: "0001234567",
        filings: {
          recent: {
            form: ["4", "4", "SC 13D", "SCHEDULE 13G/A"],
            filingDate: ["2026-12-21", "2026-12-20", "2026-11-15", "2026-10-01"],
            items: ["", "", "", ""],
            accessionNumber: ["0001-26-000001", "0001-26-000002", "0001-26-000003", "0001-26-000004"],
          },
        },
      },
      "2026-12-25",
      { cikPadded: "0001234567", sampledForm4Trades: [...t1, ...t2] },
    );

    expect(signals.cluster_buy_signal).toBe(true);
    expect(signals.open_market_buy_count_sampled).toBe(2);
    expect(signals.open_market_buy_usd_sampled).toBe(760000);
    expect(signals.schedule_13d_13g_12m).toHaveLength(2);
    expect(signals.schedule_13d_13g_12m[0]!.kind).toBe("13D(激進/控制權)");
    expect(signals.edgar_company_url).toContain("0001234567");
  });

  it("matches exact and partial Taiwan Chinese names from TWSE/TPEx directories", () => {
    const dir = [
      { code: "0050", name: "元大台灣50", exchange: "TWSE" as const, quote_type: "ETF" as const },
      { code: "2885", name: "元大金", exchange: "TWSE" as const, quote_type: "EQUITY" as const },
      { code: "6488", name: "環球晶", exchange: "TPEx" as const, quote_type: "EQUITY" as const },
    ];

    const exact = matchTwDirectoryEntries("環球晶", dir);
    expect(exact).toHaveLength(1);
    expect(exact[0]!.exact).toBe(true);
    expect(exact[0]!.yahoo_symbol).toBe("6488.TWO");

    const partial = matchTwDirectoryEntries("元大", dir);
    expect(partial).toHaveLength(2);
    expect(partial.every((c) => !c.exact)).toBe(true);
  });

  it("resolves superinvestor aliases/CIKs and computes aggregated 13F-HR QoQ diffs", () => {
    const brk = resolveSuperinvestorQuery("巴菲特");
    expect(brk.mode).toBe("resolved");
    if (brk.mode === "resolved") expect(brk.cik).toBe("0001067983");

    const customCik = resolveSuperinvestorQuery("1336528");
    expect(customCik.mode).toBe("resolved");
    if (customCik.mode === "resolved") expect(customCik.cik).toBe("0001336528");

    expect(resolveSuperinvestorQuery("list").mode).toBe("directory");

    // Multi-manager rows for APPLE should aggregate into one entry
    const latestXml = `
      <informationTable>
        <ns1:infoTable>
          <ns1:nameOfIssuer>APPLE INC</ns1:nameOfIssuer>
          <ns1:titleOfClass>COM</ns1:titleOfClass>
          <ns1:cusip>037833100</ns1:cusip>
          <ns1:value>600000000</ns1:value>
          <ns1:shrsOrPrnAmt><ns1:sshPrnamt>3000000</ns1:sshPrnamt></ns1:shrsOrPrnAmt>
        </ns1:infoTable>
        <ns1:infoTable>
          <ns1:nameOfIssuer>APPLE INC</ns1:nameOfIssuer>
          <ns1:titleOfClass>COM</ns1:titleOfClass>
          <ns1:cusip>037833100</ns1:cusip>
          <ns1:value>400000000</ns1:value>
          <ns1:shrsOrPrnAmt><ns1:sshPrnamt>2000000</ns1:sshPrnamt></ns1:shrsOrPrnAmt>
        </ns1:infoTable>
        <ns1:infoTable>
          <ns1:nameOfIssuer>NEW CO</ns1:nameOfIssuer>
          <ns1:titleOfClass>COM</ns1:titleOfClass>
          <ns1:cusip>999999100</ns1:cusip>
          <ns1:value>250000000</ns1:value>
          <ns1:shrsOrPrnAmt><ns1:sshPrnamt>1000000</ns1:sshPrnamt></ns1:shrsOrPrnAmt>
        </ns1:infoTable>
      </informationTable>`;

    const prevXml = `
      <informationTable>
        <infoTable>
          <nameOfIssuer>APPLE INC</nameOfIssuer>
          <titleOfClass>COM</titleOfClass>
          <cusip>037833100</cusip>
          <value>1200000000</value>
          <shrsOrPrnAmt><sshPrnamt>6000000</sshPrnamt></shrsOrPrnAmt>
        </infoTable>
        <infoTable>
          <nameOfIssuer>SOLD CO</nameOfIssuer>
          <titleOfClass>COM</titleOfClass>
          <cusip>111111100</cusip>
          <value>100000000</value>
          <shrsOrPrnAmt><sshPrnamt>500000</sshPrnamt></shrsOrPrnAmt>
        </infoTable>
      </informationTable>`;

    const latest = parse13fInfoTableXml(latestXml);
    const prev = parse13fInfoTableXml(prevXml);
    expect(latest).toHaveLength(2);
    expect(latest[0]!.shares).toBe(5000000);
    expect(latest[0]!.value_usd).toBe(1000000000);

    const diff = diff13fQuarters(latest, prev);
    expect(diff.total_value_usd).toBe(1250000000);
    expect(diff.top_holdings[0]!.issuer).toBe("APPLE INC");
    expect(diff.top_holdings[0]!.weight_pct).toBe(80);
    expect(diff.top_holdings[0]!.qoq_action).toBe("減碼");
    expect(diff.top_holdings[1]!.issuer).toBe("NEW CO");
    expect(diff.top_holdings[1]!.qoq_action).toBe("新進");
    expect(diff.exited_positions).toHaveLength(1);
    expect(diff.exited_positions[0]!.issuer).toBe("SOLD CO");
  });
});
