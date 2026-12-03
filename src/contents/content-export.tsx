import React, { useState } from 'react';
import { Button, Tooltip, Modal, Tree, notification, Progress } from 'antd';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faShareFromSquare } from '@fortawesome/free-regular-svg-icons';
import { faRefresh, faFileLines, faFileExcel, faFolder } from '@fortawesome/free-solid-svg-icons';
import type { PlasmoCSConfig } from 'plasmo';
import {
    collectFilesForSelectedNodes,
    getInitialRootNodes,
    loadNodeChildren
} from '../services/export-service';
import type { LoadProgress, TreeDataNode } from '../types/feishu';
import { getFileExtensionByObjType } from '../utils/common';
import { createExportTask, download, waitForExportResult } from '../api/feishu-api';
import { getCurrentTimestamp, sleep } from '../utils/common';
import JSZip from 'jszip';
import saveAs from 'file-saver';

import '../styles/content-menu.css';
import { analytics } from '../utils/baidu-analytics';

/**
 * Plasmo 内容脚本配置
 */
export const config: PlasmoCSConfig = {
    matches: ["https://*.feishu.cn/drive/*", "https://*.feishu.cn/wiki/*"],
    run_at: "document_idle"
};

/**
 * 获取根容器，用于挂载 React 组件
 * @returns {Promise<HTMLElement>} 返回一个 Promise，解析为挂载点元素
 */
export const getRootContainer = async () => {
    let referenceElement;
    // 尝试多次查找挂载点
    for (let retryCount = 0; retryCount < 50 && !referenceElement; retryCount++) {
        await sleep(500);
        referenceElement = document.querySelector('.new-notice-wrapper') || document.querySelector('.suite-notice-center');
        console.log('getRootContainer: 查找挂载点', referenceElement);
    }
    const menuContainer = document.createElement('div');
    // 将挂载点插入到参考元素之前
    referenceElement.insertAdjacentElement('afterend', menuContainer);
    return menuContainer;
};

/**
 * 不可变更新树节点的子节点列表
 */
function updateTreeData(list: TreeDataNode[], key: React.Key, children: TreeDataNode[]): TreeDataNode[] {
    return list.map(node => {
        if (node.key === key) {
            return {
                ...node,
                children,
                isLeaf: children.length === 0
            };
        }
        if (node.children) {
            return {
                ...node,
                children: updateTreeData(node.children, key, children)
            };
        }
        return node;
    });
}

/**
 * 提取最小勾选节点集合（若父目录已被勾选，则不再重复收集其下子节点）
 */
function getMinimalSelectedNodes(
    nodes: TreeDataNode[],
    checkedKeySet: Set<string>,
    ancestorChecked = false
): TreeDataNode[] {
    const result: TreeDataNode[] = [];
    for (const node of nodes) {
        const isChecked = checkedKeySet.has(String(node.key));
        if (isChecked && !ancestorChecked) {
            result.push(node);
            continue;
        }
        if (node.children && node.children.length > 0) {
            result.push(...getMinimalSelectedNodes(node.children, checkedKeySet, ancestorChecked || isChecked));
        }
    }
    return result;
}

/**
 * 导出菜单组件
 * @constructor
 */
const Menu: React.FC = () => {

    const [isModalOpen, setIsModalOpen] = useState(false);
    const [treeData, setTreeData] = useState<TreeDataNode[]>(() => getInitialRootNodes());
    const [checkedKeys, setCheckedKeys] = useState<React.Key[]>([]);
    const [selectedKeys, setSelectedKeys] = useState<React.Key[]>([]);
    const [expandedKeys, setExpandedKeys] = useState<React.Key[]>([]);
    const [loadedKeys, setLoadedKeys] = useState<React.Key[]>([]);
    const [api, contextHolder] = notification.useNotification();

    /**
     * 渲染加载/扫描进度通知内容
     */
    const renderProgressDescription = (progress: LoadProgress) => (
        <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12px', marginBottom: '4px' }}>
                <span>{progress.stage}</span>
                <span style={{ color: '#8c8c8c' }}>已发现 {progress.fileCount} 个文件</span>
            </div>
            <Progress percent={progress.percent} size="small" status="active" />
            {progress.currentItem && (
                <div
                    style={{
                        fontSize: '12px',
                        color: '#8c8c8c',
                        marginTop: '2px',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap'
                    }}
                    title={progress.currentItem}
                >
                    {progress.currentItem}
                </div>
            )}
        </div>
    );

    /**
     * 按需扫描所选目录并导出文档
     * @param {TreeDataNode[]} selectedNodes - 最小勾选节点集合
     */
    async function onExportDocs(selectedNodes: TreeDataNode[]) {
        console.log('onExportDocs: 开始按需导出，选定的节点:', selectedNodes);
        analytics.trackPageView('/export/start', '开始导出');
        const zip = new JSZip();
        try {
            const hasFolder = selectedNodes.some(node => node.type === 'folder');
            if (hasFolder) {
                api.info({
                    key: 'export-progress',
                    message: '正在加载所选目录的文档...',
                    description: renderProgressDescription({
                        percent: 0,
                        stage: '准备扫描所选目录...',
                        fileCount: 0,
                        folderCount: 0
                    }),
                    duration: 0,
                });
            }

            const exportList = await collectFilesForSelectedNodes(selectedNodes, (progress) => {
                api.info({
                    key: 'export-progress',
                    message: '正在加载所选目录的文档...',
                    description: renderProgressDescription(progress),
                    duration: 0,
                });
            });

            console.log(`onExportDocs: 待导出的文件列表，共 ${exportList.length} 个`, exportList);

            if (exportList.length === 0) {
                api.warning({
                    key: 'export-progress',
                    message: '未找到可导出的文档',
                    description: '所选目录中没有可导出的文档，请重新选择。',
                    duration: 4,
                });
                return;
            }

            api.info({
                key: 'export-progress',
                message: '正在准备导出...',
                description: `共 ${exportList.length} 个文件`,
                duration: 0, // 持续显示，直到手动关闭
            });

            let count = 0;
            const batchSize = 2; // 设置批处理大小为2

            for (let i = 0; i < exportList.length; i += batchSize) {
                const batch = exportList.slice(i, i + batchSize);
                await Promise.all(batch.map(async (file) => {
                    const percent = Math.round(((++count) / exportList.length) * 100);
                    api.info({
                        key: 'export-progress',
                        message: `正在导出 (${count}/${exportList.length})`,
                        description: <>
                            <div>{file.name}</div>
                            <Progress percent={percent} />
                        </>,
                        duration: 0,
                    });

                    try {
                        const taskId = await createExportTask({
                            token: file.obj_token,
                            obj_type: file.obj_type
                        });
                        console.log(`onExportDocs: 创建导出任务成功，文件: ${file.name}, 任务ID: ${taskId}`);

                        if (taskId) {
                            const result = await waitForExportResult(taskId, file.obj_token, file.obj_type);
                            console.log(`onExportDocs: 获取导出结果成功，文件: ${file.name}`, result);

                            if (result && result.url) {
                                const fileContent = await download(result.url, result.type);
                                if (fileContent) {
                                    // 创建文件夹结构
                                    const folderPath = file.path || '';
                                    const fileName = `${file.name}.${result.type}`;
                                    const fullPath = folderPath ? `${folderPath}/${fileName}` : fileName;
                                    zip.file(fullPath, fileContent);
                                    console.log(`onExportDocs: 文件 ${fileName} 已添加到 zip`);
                                }
                            }
                        }
                    } catch (error) {
                        console.error(`onExportDocs: 导出文件 ${file.name} 失败`, error);
                        analytics.trackError(`导出文件失败`);
                        api.error({
                            message: '文件导出失败',
                            description: `导出 ${file.name} 时出错，已跳过。`,
                            duration: 3,
                        });
                    }
                }));
            }

            console.log('onExportDocs: 所有文件处理完成，开始生成 zip 文件');
            const content = await zip.generateAsync({ type: 'blob' });
            saveAs(content, `飞书文档导出-${getCurrentTimestamp()}.zip`);
            console.log('onExportDocs: zip 文件生成并保存成功');
            analytics.trackPageView('/export/success', '导出成功');

            api.success({
                key: 'export-progress',
                message: '导出完成',
                description: `共 ${exportList.length} 个文档已成功导出。`,
                duration: 5,
            });
        } catch (error) {
            console.error('onExportDocs: 导出过程中发生严重错误', error);
            analytics.trackError('导出过程中发生严重错误');
            api.error({
                key: 'export-progress',
                message: '导出失败',
                description: '导出过程中发生错误，请检查控制台日志。'
            });
        }
    }

    /**
     * 显示模态框（按需懒加载模式，直接打开）
     */
    const showModal = () => {
        console.log('showModal: 打开按需导出模态框');
        if (treeData.length === 0) {
            setTreeData(getInitialRootNodes());
        }
        setIsModalOpen(true);
    };

    /**
     * 展开树节点时按需加载直接子节点
     */
    const onLoadData = async (treeNode: any) => {
        const node = treeNode as TreeDataNode;
        if (node.children && node.children.length > 0) {
            return;
        }
        const children = await loadNodeChildren(node);
        setTreeData(origin => updateTreeData(origin, node.key, children));
        setLoadedKeys(prev => (prev.includes(node.key) ? prev : [...prev, node.key]));

        // 如果展开前父节点已被勾选，同步勾选刚加载出的子节点以保持复选框状态一致
        if (checkedKeys.includes(node.key) && children.length > 0) {
            setCheckedKeys(prev => {
                const keySet = new Set(prev);
                children.forEach(child => keySet.add(child.key));
                return Array.from(keySet);
            });
        }
    };

    /**
     * 模态框确认按钮点击事件处理
     */
    const handleOk = () => {
        setIsModalOpen(false);
        console.log('handleOk: 确认导出，选中的 keys:', checkedKeys);
        if (!checkedKeys.length) {
            console.log('handleOk: 未选择任何文件或目录，操作取消');
            return;
        }

        const checkedKeySet = new Set(checkedKeys.map(key => String(key)));
        const selectedNodes = getMinimalSelectedNodes(treeData, checkedKeySet);
        if (selectedNodes.length === 0) {
            console.log('handleOk: 未匹配到有效节点，操作取消');
            return;
        }

        onExportDocs(selectedNodes);
    };

    /**
     * 模态框取消按钮点击事件处理
     */
    const handleCancel = () => {
        console.log('handleCancel: 取消导出');
        setIsModalOpen(false);
        setCheckedKeys([]);
    };

    /**
     * 重置目录树以便重新按需拉取最新目录
     */
    const handleRefresh = () => {
        console.log('handleRefresh: 重置目录树');
        setLoadedKeys([]);
        setExpandedKeys([]);
        setCheckedKeys([]);
        setTreeData(getInitialRootNodes());
        api['success']({
            key: 'refresh notification',
            message: '目录已重置',
            description: '展开文件夹即可重新拉取最新目录内容。',
            duration: 2,
        });
    };

    /**
     * Tree 组件 check 事件处理
     * @param checkedKeysValue
     */
    const onCheck = (checkedKeysValue: any) => {
        console.log('onCheck: 选中项变化', checkedKeysValue);
        setCheckedKeys(checkedKeysValue);
    };

    /**
     * Tree 组件 select 事件处理
     * @param selectedKeysValue
     */
    const onSelect = (selectedKeysValue: React.Key[]) => {
        console.log('onSelect: 选中项变化', selectedKeysValue);
        setSelectedKeys(selectedKeysValue);
    };

    return (
        <>
            {contextHolder}
            <Tooltip placement="bottom" title='批量导出'>
                <Button 
                    type="text" 
                    onClick={showModal} 
                    icon={<FontAwesomeIcon icon={faShareFromSquare} />} 
                    style={{ 
                        marginLeft: '8px', 
                        color: 'var(--icon-n2)',
                        height: '28px',
                        width: '28px'
                    }} 
                />
            </Tooltip>
            <Modal 
                title={
                    <div style={{ display: 'flex', alignItems: 'center' }}>
                        <span style={{ fontSize: '16px', fontWeight: '600' }}>选择要导出的文件或文件夹</span>
                        <Tooltip title="重置目录树（重新按需拉取）">
                            <Button 
                                type="text" 
                                icon={<FontAwesomeIcon icon={faRefresh} />}
                                onClick={handleRefresh}
                                style={{ color: 'var(--icon-n2)'}}
                            />
                        </Tooltip>
                    </div>
                }
                open={isModalOpen} 
                onOk={handleOk} 
                okText='确认导出' 
                onCancel={handleCancel} 
                cancelText='取消'
                width={600}
                style={{ top: 20 }}
            >
                <div style={{ fontSize: '12px', color: '#8c8c8c', marginTop: '8px' }}>
                    按需加载模式：展开目录浏览，或直接勾选文件夹后点确认，仅扫描所选目录内的文档。
                </div>
                <div style={{ maxHeight: '400px', overflow: 'auto', marginTop: '12px', marginBottom: '15px' }}>
                    <Tree
                        checkable
                        loadData={onLoadData}
                        loadedKeys={loadedKeys}
                        expandedKeys={expandedKeys}
                        onExpand={(keys) => setExpandedKeys(keys)}
                        onCheck={onCheck}
                        checkedKeys={checkedKeys}
                        onSelect={onSelect}
                        selectedKeys={selectedKeys}
                        treeData={treeData}
                        showIcon={false}
                        height={350}
                        itemHeight={28}
                        blockNode={true}
                        titleRender={(node: any) => {
                            let icon;
                            if (node.type === 'folder') {
                                icon = faFolder;
                            } else {
                                const fileType = getFileExtensionByObjType(node.obj_type);
                                if (fileType === 'docx') {
                                    icon = faFileLines;
                                } else if (fileType === 'xlsx') {
                                    icon = faFileExcel;
                                }
                            }
                            return (
                                <div style={{ display: 'flex', alignItems: 'center' }}>
                                    {icon && <FontAwesomeIcon icon={icon} style={{ marginRight: 8, color: 'var(--icon-n2)' }} />}
                                    <span>{node.title}</span>
                                </div>
                            );
                        }}
                    />
                </div>
            </Modal>

        </>
    )
}

export default Menu;
