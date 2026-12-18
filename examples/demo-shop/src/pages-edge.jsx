import React from 'react';
import { Banner } from '@astryxdesign/core/Banner';
import {
  Badge,
  Divider,
  KeyValueRow,
  Link,
  Price,
  ProductLine,
  ShopButton,
  ShopCard,
  ShopShell,
  StatusBlock,
  Text,
} from './components.jsx';

export function PayTimeoutPage() {
  return (
    <ShopShell title="支付结果" narrow>
      <StatusBlock
        iconName="warning"
        tone="warn"
        title="支付超时"
        description="订单已超过 30 分钟未支付"
      />
      <div className="row">
        <ShopButton label="查看订单" variant="secondary" href="/orders.html" grow />
        <ShopButton label="重新支付" variant="primary" href="/pay.html" grow />
      </div>
    </ShopShell>
  );
}

export function StockChangePage() {
  return (
    <ShopShell
      title="确认订单"
      back
      narrow
      dock={
        <>
          <ShopButton label="返回购物车" variant="secondary" href="/cart.html" grow />
          <ShopButton label="移除并继续" variant="primary" href="/confirm.html" grow />
        </>
      }
    >
      <Banner status="warning" title="部分商品库存发生变化，请确认后再提交" />
      <ShopCard>
        <ProductLine
          image="images/coffee-gift-box.jpg"
          alt="精装咖啡礼盒"
          name="精装咖啡礼盒"
          spec="深烘 · 8 袋装"
          price="128.00"
          trailing={<Badge label="仅剩 1 件" variant="warning" />}
        />
        <Divider />
        <ProductLine
          image="images/pour-over-kettle.jpg"
          alt="限定手冲壶"
          name="限定手冲壶"
          spec="玫红 · 0.6L"
          price="199.00"
          trailing={<Badge label="已售罄" variant="error" />}
        />
        <Divider />
        <ProductLine
          image="images/ceramic-dripper.jpg"
          alt="手冲陶瓷滤杯"
          name="手冲陶瓷滤杯"
          spec="米白 · 02 号"
          price="40.00"
          trailing={<Text color="secondary" size="sm">× 1</Text>}
        />
      </ShopCard>
      <ShopCard>
        <KeyValueRow label="应付金额" value="168.00" isPrice />
      </ShopCard>
    </ShopShell>
  );
}

const ADDRESSES = [
  {
    name: '林小满',
    phone: '138****5678',
    detail: '上海市浦东新区世纪大道 100 号 12 楼',
    tags: [{ label: '默认', variant: 'info' }, { label: '公司', variant: 'neutral' }],
  },
  {
    name: '林小满',
    phone: '138****5678',
    detail: '杭州市西湖区文三路 398 号东部软件园 3 幢 502 室',
    tags: [{ label: '家', variant: 'neutral' }],
  },
  {
    name: '陈大海',
    phone: '139****0021',
    detail: '成都市高新区天府大道北段 1700 号',
    tags: [{ label: '父母', variant: 'neutral' }],
  },
];

export function AddressesPage() {
  return (
    <ShopShell
      title="常用地址"
      back
      narrow
      action={{ label: '新增', href: '/addresses.html' }}
    >
      {ADDRESSES.map(addr => (
        <ShopCard key={addr.detail}>
          <div className="row between">
            <Text weight="bold">{addr.name}</Text>
            <Text color="secondary" size="sm">{addr.phone}</Text>
          </div>
          <Text>{addr.detail}</Text>
          <div className="row between">
            <span className="sep">
              {addr.tags.map(tag => (
                <Badge key={tag.label} label={tag.label} variant={tag.variant} />
              ))}
            </span>
            <Link href="/addresses.html" weight="semibold">编辑</Link>
          </div>
        </ShopCard>
      ))}
    </ShopShell>
  );
}

export function EmptyPage() {
  return (
    <ShopShell title="购物车" narrow>
      <StatusBlock
        iconName="info"
        tone="neutral"
        title="购物车还是空的"
        actions={<ShopButton label="去逛逛" variant="primary" href="/home.html" />}
      />
    </ShopShell>
  );
}

export function LongTextPage() {
  return (
    <ShopShell
      title="确认订单"
      back
      narrow
      dock={
        <>
          <div className="total">
            合计 <Price value="15,588.00" />
          </div>
          <ShopButton label="提交订单" variant="primary" href="/pay.html" />
        </>
      }
    >
      <ShopCard>
        <div className="row between">
          <b className="ellipsis">收件人：阿卜杜勒·拉赫曼·伊本·穆罕默德·阿尔·沙里夫</b>
          <Text color="secondary" size="sm">138****5678</Text>
        </div>
        <Text>新疆维吾尔自治区乌鲁木齐市天山区解放北路与中山路交叉口西北侧阳光天地商业综合体 B 座 28 层 2806-2809 室（电梯直达，前台代收，请勿放置快递柜）</Text>
      </ShopCard>
      <ShopCard>
        <ProductLine
          image="images/pour-over-kettle.jpg"
          alt="【限量联名款】"
          name="【限量联名款】超轻量便携手冲咖啡壶套装 不锈钢细口壶 + 陶瓷滤杯 + 分享壶 + 滤纸 100 张 送礼首选 全国包邮 七天无理由退换"
          spec="规格：玫瑰金 · 套装 A（含 2 个品鉴杯与便携收纳包）"
          price="1,299.00"
          trailing={<Text color="secondary" size="sm">× 12</Text>}
          clampName
          ellipsisSpec
        />
      </ShopCard>
      <ShopCard title="订单备注">
        <Text as="p">请在工作日 9:00-18:00 之间派送，如遇前台无人请联系 13800000000 或 021-12345678 转 8002；包裹较重，请务必使用推车，若外包装有破损请当场拒收并联系客服，感谢配合。</Text>
        <Text as="p" color="secondary" size="sm" wordBreak="break-all">
          FEEDBACK-20261213-ABCDEFGHIJKLMNOPQRSTUVWXYZ-0123456789-ABCDEFGHIJKLMNOPQRSTUVWXYZ
        </Text>
      </ShopCard>
    </ShopShell>
  );
}
