import { providerExports } from "./connectors/provider-test-fixture.mjs";
import assert from "node:assert/strict";
import test from "node:test";

const {
  createFeishuBitableRecord,
  createFeishuDocComment,
  inspectFeishuBitableSchema,
  listFeishuBitableRecords,
  updateFeishuBitableRecord,
} = providerExports("feishu");

function makeMockFeishuCtx(fetchImpl) {
  return {
    endpoint: {
      id: "ep_feishu_test",
      platform: "feishu",
      label: "飞书测试",
      enabled: true,
      externalAppId: "cli_test_app",
      config: { domain: "https://open.feishu.cn" },
      createdAt: 1,
      updatedAt: 1,
    },
    secrets: {
      appId: "cli_test_app",
      appSecret: "sec_test",
      userAccessToken: "u-valid-token",
      userAccessTokenExpiresAt: String(Date.now() + 3600_000),
      userOAuthScopes: "bitable:app bitable:app:readonly wiki:wiki:readonly drive:drive",
    },
    saveSecrets: async () => {},
    patchEndpointConfig: () => {},
    fetchImpl,
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("Feishu Bitable read/write symmetry: inspect schema, structured list, update, create, and doc comment", async () => {
  const requests = [];
  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    const method = (init.method || "GET").toUpperCase();
    requests.push({ method, url: u, body: init.body ? JSON.parse(String(init.body)) : undefined });

    if (u.includes("/open-apis/wiki/v2/spaces/get_node")) {
      return jsonResponse({ code: 0, data: { node: { obj_type: "bitable", obj_token: "app_wiki_1", title: "团队缺陷库" } } });
    }
    if (u.endsWith("/open-apis/bitable/v1/apps/app_wiki_1")) {
      return jsonResponse({ code: 0, data: { app: { name: "团队缺陷库" } } });
    }
    if (u.includes("/apps/app_wiki_1/tables?")) {
      return jsonResponse({ code: 0, data: { items: [{ table_id: "tbl_bugs", name: "Bug 列表", revision: 3 }], has_more: false } });
    }
    if (u.includes("/tables/tbl_bugs/views")) {
      return jsonResponse({ code: 0, data: { items: [{ view_id: "vew_open", view_name: "待排查视图", view_type: "grid" }] } });
    }
    if (u.includes("/tables/tbl_bugs/fields")) {
      return jsonResponse({
        code: 0,
        data: {
          items: [
            { field_id: "fld1", field_name: "标题", type: 1, is_primary: true },
            { field_id: "fld2", field_name: "状态", type: 3, property: { options: [{ name: "待排查" }, { name: "待验证" }] } },
          ],
        },
      });
    }
    if (u.includes("/tables/tbl_bugs/records/search")) {
      return jsonResponse({
        code: 0,
        data: {
          total: 1,
          has_more: false,
          items: [
            {
              record_id: "rec_101",
              created_time: 1700000000000,
              last_modified_time: 1700000100000,
              fields: {
                标题: [{ type: "text", text: "登录弹窗闪烁" }],
                状态: "待排查",
              },
            },
          ],
        },
      });
    }
    if (method === "PUT" && u.includes("/tables/tbl_bugs/records/rec_101")) {
      return jsonResponse({
        code: 0,
        data: { record: { record_id: "rec_101", fields: { 状态: "待验证", PR链接: "https://github.com/a/b/pull/9" } } },
      });
    }
    if (method === "POST" && u.endsWith("/tables/tbl_bugs/records")) {
      return jsonResponse({
        code: 0,
        data: { record: { record_id: "rec_202", fields: { 标题: "新问题" } } },
      });
    }
    if (method === "POST" && u.includes("/open-apis/drive/v1/files/docx_99/comments")) {
      return jsonResponse({
        code: 0,
        data: { comment_id: "cmt_7", reply_list: { replies: [{ reply_id: "rep_8" }] } },
      });
    }
    return jsonResponse({ code: 404, msg: `unmocked ${method} ${u}` }, 404);
  };

  const ctx = makeMockFeishuCtx(mockFetch);

  // 1. Inspect Wiki-embedded Bitable schema
  const inspected = await inspectFeishuBitableSchema(ctx, {
    urlOrToken: "https://my.feishu.cn/wiki/wik_node_1?table=tbl_bugs&view=vew_open",
  });
  assert.equal(inspected.ok, true);
  if (inspected.ok) {
    assert.equal(inspected.appToken, "app_wiki_1");
    assert.equal(inspected.activeTableId, "tbl_bugs");
    assert.equal(inspected.activeViewName, "待排查视图");
    assert.equal(inspected.fields.length, 2);
    assert.deepEqual(inspected.fields[1].options, ["待排查", "待验证"]);
    assert.equal(inspected.sampleRecords[0].fields.标题, "登录弹窗闪烁");
  }

  // 2. Structured records list
  const listed = await listFeishuBitableRecords(ctx, {
    urlOrToken: "https://my.feishu.cn/wiki/wik_node_1?table=tbl_bugs",
  });
  assert.equal(listed.ok, true);
  if (listed.ok) {
    assert.equal(listed.records.length, 1);
    assert.equal(listed.records[0].recordId, "rec_101");
    assert.match(listed.records[0].recordUrl ?? "", /record=rec_101/);
  }

  // 3. Update record
  const updated = await updateFeishuBitableRecord(ctx, {
    urlOrToken: "https://my.feishu.cn/wiki/wik_node_1?table=tbl_bugs",
    recordId: "rec_101",
    fields: { 状态: "待验证", PR链接: "https://github.com/a/b/pull/9" },
  });
  assert.equal(updated.ok, true);
  if (updated.ok) {
    assert.equal(updated.fields.状态, "待验证");
  }

  // 4. Create record
  const created = await createFeishuBitableRecord(ctx, {
    urlOrToken: "https://my.feishu.cn/wiki/wik_node_1?table=tbl_bugs",
    fields: { 标题: "新问题" },
  });
  assert.equal(created.ok, true);
  if (created.ok) {
    assert.equal(created.recordId, "rec_202");
  }

  // 5. Doc comment
  const commented = await createFeishuDocComment(ctx, {
    urlOrToken: "https://my.feishu.cn/docx/docx_99",
    content: "排查完成，见 PR #9",
  });
  assert.equal(commented.ok, true);
  if (commented.ok) {
    assert.equal(commented.commentId, "cmt_7");
    assert.equal(commented.replyId, "rep_8");
  }
});
